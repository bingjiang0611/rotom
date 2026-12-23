import { checkpointGoalActiveTime } from "./accounting.js";
import { formatError, notifyTerminal } from "./errors.js";
import {
	createGoalContextContract,
	createInactiveGoalContextContract,
	hasGoalContextContract,
	hasGoalContextContractHistory,
	hasInactiveGoalContextContract,
} from "./goal-contract.js";
import {
	type ActiveGoal,
	clearLegacyPersistedGoal,
	createGoalStatePersistenceCursor,
	serializeGoalState,
	shouldPersistGoalState,
} from "./persistence.js";
import { buildContinuePrompt } from "./prompts.js";
import type { GoalRuntime } from "./runtime.js";
import {
	BUDGET_WRAP_UP_MESSAGE_TYPE,
	buildGoalStateSnapshot,
	continuationMarker,
	GOAL_STATE_ENTRY_TYPE,
	type GoalSettingsRuntimeSnapshot,
	goalContractEntries,
	hasPendingMessages,
	isTerminalGoalStatus,
	STATUS_KEY,
	type StatusContext,
	sendPrompt,
} from "./runtime-state.js";
import { resetGoalSafetyEpoch } from "./safety.js";
import type { GoalWait } from "./wait.js";

export function requestContinuationOn(
	runtime: GoalRuntime,
	goal: ActiveGoal,
	nextAction?: string,
) {
	if (!runtime.ownsWorkflow(goal)) return false;
	if (goal.waiting || runtime.hasContinuationWorkForGoal(goal.id)) return false;
	const marker = continuationMarker(goal);
	runtime.continuationIntent = {
		goalId: goal.id,
		iteration: goal.iteration,
		marker,
		prompt: buildContinuePrompt(goal, marker, nextAction),
	};
	return true;
}

export function dispatchContinuationIfSettledOn(runtime: GoalRuntime, ctx: StatusContext) {
	const intent = runtime.continuationIntent;
	if (!runtime.ownsWorkflow()) {
		runtime.cancelContinuationWork();
		return false;
	}
	if (!intent) return false;
	if (runtime.activeGoal?.status === "active" && !runtime.goalToolsAvailable()) {
		runtime.pauseGoalForUnavailableTools(ctx);
		return false;
	}
	if (
		!runtime.activeGoal ||
		runtime.activeGoal.id !== intent.goalId ||
		runtime.activeGoal.status !== "active" ||
		runtime.activeGoal.waiting
	) {
		runtime.continuationIntent = undefined;
		return false;
	}
	if (
		runtime.enforceAutomaticTurnLimit(ctx, false) ||
		runtime.enforceCheckpointGuardrail(ctx, false) ||
		runtime.enforceNoProgressLimit(ctx)
	) {
		return false;
	}
	if (ctx.isIdle?.() !== true || hasPendingMessages(ctx)) return false;

	runtime.clearContinuationDispatchTimer();
	runtime.continuationIntent = undefined;
	runtime.continuationDelivery = intent;
	try {
		runtime.pi.sendUserMessage(intent.prompt, { deliverAs: "followUp" });
		return true;
	} catch (error) {
		if (runtime.continuationDelivery?.marker === intent.marker) {
			runtime.continuationDelivery = undefined;
		}
		if (runtime.activeGoal?.id === intent.goalId && runtime.activeGoal.status === "active") {
			runtime.continuationIntent = intent;
		}
		notifyTerminal(ctx.ui, `Goal prompt failed: ${formatError(error)}`, "error");
		return false;
	}
}

export function enterGoalWaitOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	goalId: string,
	waiting: GoalWait,
) {
	const goal = runtime.activeGoal;
	if (!goal || goal.id !== goalId || !runtime.ownsWorkflow(goal)) return undefined;
	runtime.recordGoalUsage(goal, ctx, false);
	runtime.cancelContinuationWork();
	runtime.clearGoalRecoveryForGoal(goal.id);
	runtime.clearGoalWaitTimer();
	runtime.activeGoal = {
		...goal,
		waiting,
		recovery: undefined,
		activeStartedAt: undefined,
		updatedAt: Date.now(),
	};
	runtime.persistGoal(runtime.activeGoal);
	runtime.updateStatus(ctx, runtime.activeGoal);
	runtime.restoreGoalWaitTimer(ctx);
	return runtime.activeGoal;
}

export function clearGoalWaitOn(runtime: GoalRuntime, ctx: StatusContext, goalId: string) {
	const goal = runtime.activeGoal;
	if (!goal || goal.id !== goalId || !runtime.ownsWorkflow(goal) || !goal.waiting) return false;
	runtime.clearGoalWaitTimer();
	const { waiting: _waiting, ...nextGoal } = goal;
	const now = Date.now();
	checkpointGoalActiveTime(nextGoal, now, true);
	nextGoal.updatedAt = now;
	runtime.activeGoal = nextGoal;
	runtime.persistGoal(runtime.activeGoal);
	runtime.updateStatus(ctx, runtime.activeGoal);
	return true;
}

export function dispatchDueGoalWaitOn(runtime: GoalRuntime, ctx: StatusContext) {
	const goal = runtime.activeGoal;
	if (!runtime.ownsWorkflow(goal)) return false;
	const waiting = goal?.status === "active" ? goal.waiting : undefined;
	const resumeAt = waiting?.resumeAt;
	if (!goal || !waiting || resumeAt === undefined) return false;
	const retry = runtime.goalWaitDeadlineRetry;
	const matchingRetry =
		retry?.goalId === goal.id && retry.resumeAt === resumeAt ? retry : undefined;
	if (matchingRetry?.exhausted) return false;
	const wakeAt = matchingRetry?.retryAt ?? resumeAt;
	if (Date.now() < wakeAt) return false;
	const retryAttempt = matchingRetry?.retryAt !== undefined;
	if (ctx.isIdle?.() !== true || hasPendingMessages(ctx)) return false;
	if (retryAttempt) runtime.goalWaitDeadlineRetry = undefined;
	if (!runtime.clearGoalWait(ctx, goal.id)) return false;
	const resumedGoal = runtime.activeGoal;
	if (!resumedGoal || resumedGoal.id !== goal.id || resumedGoal.status !== "active") return false;
	runtime.requestContinuation(resumedGoal);
	const dispatched = runtime.dispatchContinuationIfSettled(ctx);
	if (dispatched) return true;
	if (
		runtime.activeGoal?.id === goal.id &&
		runtime.activeGoal.status === "active" &&
		runtime.continuationIntent?.goalId === goal.id
	) {
		restoreGoalWaitAfterDeadlineFailureOn(runtime, ctx, goal.id, waiting, !retryAttempt);
	}
	return false;
}

function restoreGoalWaitAfterDeadlineFailureOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	goalId: string,
	waiting: GoalWait,
	allowRetry: boolean,
) {
	const goal = runtime.activeGoal;
	if (!goal || goal.id !== goalId || goal.status !== "active" || waiting.resumeAt === undefined) {
		return;
	}
	runtime.cancelContinuationWork();
	runtime.recordGoalUsage(goal, ctx, false);
	runtime.clearGoalWaitTimerOnly();
	runtime.activeGoal = {
		...goal,
		waiting,
		activeStartedAt: undefined,
		updatedAt: Date.now(),
	};
	const retryAt = allowRetry ? Date.now() + 1_000 : undefined;
	runtime.goalWaitDeadlineRetry = {
		goalId,
		resumeAt: waiting.resumeAt,
		retryAt,
		exhausted: !allowRetry,
	};
	runtime.persistGoal(runtime.activeGoal);
	runtime.updateStatus(ctx, runtime.activeGoal);
	if (retryAt !== undefined) runtime.scheduleGoalWaitTimer(ctx, goalId, retryAt);
}

export function snapshotSettingsApplicationStateOn(
	runtime: GoalRuntime,
): GoalSettingsRuntimeSnapshot {
	return {
		settings: structuredClone(runtime.settings),
		activeGoal: runtime.activeGoal ? structuredClone(runtime.activeGoal) : undefined,
		legacyQueueState: runtime.legacyQueueState
			? structuredClone(runtime.legacyQueueState)
			: undefined,
		legacyExperimentalGoalsSetting: runtime.legacyExperimentalGoalsSetting,
		continuationIntent: runtime.continuationIntent
			? structuredClone(runtime.continuationIntent)
			: undefined,
		continuationDelivery: runtime.continuationDelivery
			? structuredClone(runtime.continuationDelivery)
			: undefined,
		goalRecovery: runtime.goalRecovery ? structuredClone(runtime.goalRecovery) : undefined,
		budgetWrapUp: runtime.budgetWrapUp ? structuredClone(runtime.budgetWrapUp) : undefined,
		guardAbortGoalId: runtime.guardAbortGoalId,
		staleGoalToolCallsBlocked: runtime.staleGoalToolCallsBlocked,
		cancelledContinuationMarkers: [...runtime.cancelledContinuationMarkers],
		terminalDetails: runtime.getTerminalDetails()
			? structuredClone(runtime.getTerminalDetails())
			: undefined,
	};
}

export function restoreSettingsApplicationStateOn(
	runtime: GoalRuntime,
	snapshot: GoalSettingsRuntimeSnapshot,
) {
	if (snapshot.activeGoal?.status === "active" && !runtime.acquireWorkflow()) {
		throw new Error("another workflow became active before Goal settings could roll back");
	}
	runtime.settings = structuredClone(snapshot.settings);
	runtime.activeGoal = snapshot.activeGoal ? structuredClone(snapshot.activeGoal) : undefined;
	runtime.legacyQueueState = snapshot.legacyQueueState
		? structuredClone(snapshot.legacyQueueState)
		: undefined;
	runtime.legacyExperimentalGoalsSetting = snapshot.legacyExperimentalGoalsSetting;
	runtime.continuationIntent = snapshot.continuationIntent
		? structuredClone(snapshot.continuationIntent)
		: undefined;
	runtime.continuationDelivery = snapshot.continuationDelivery
		? structuredClone(snapshot.continuationDelivery)
		: undefined;
	runtime.goalRecovery = snapshot.goalRecovery
		? structuredClone(snapshot.goalRecovery)
		: undefined;
	runtime.budgetWrapUp = snapshot.budgetWrapUp
		? structuredClone(snapshot.budgetWrapUp)
		: undefined;
	runtime.guardAbortGoalId = snapshot.guardAbortGoalId;
	runtime.staleGoalToolCallsBlocked = snapshot.staleGoalToolCallsBlocked;
	runtime.replaceCancelledContinuationMarkers(snapshot.cancelledContinuationMarkers);
	runtime.setTerminalDetailsSnapshot(
		snapshot.terminalDetails ? structuredClone(snapshot.terminalDetails) : undefined,
	);
	if (runtime.activeGoal?.status === "active") runtime.activateGoalTools();
	else runtime.deactivateGoalTools();
}

export function isActiveBudgetWrapUpMessageOn(runtime: GoalRuntime, message: unknown) {
	if (!message || typeof message !== "object") return false;
	const candidate = message as {
		role?: unknown;
		customType?: unknown;
		details?: { goalId?: unknown };
	};
	return (
		candidate.role === "custom" &&
		candidate.customType === BUDGET_WRAP_UP_MESSAGE_TYPE &&
		typeof candidate.details?.goalId === "string" &&
		candidate.details.goalId === runtime.budgetWrapUp?.goalId &&
		candidate.details.goalId === runtime.activeGoal?.id
	);
}

export function keepBudgetWrapUpMessageOn(runtime: GoalRuntime, message: unknown) {
	if (!message || typeof message !== "object") return true;
	const candidate = message as { role?: unknown; customType?: unknown };
	if (candidate.role !== "custom" || candidate.customType !== BUDGET_WRAP_UP_MESSAGE_TYPE) {
		return true;
	}
	return isActiveBudgetWrapUpMessageOn(runtime, message);
}

export function goalContextContractForPromptOn(ctx: StatusContext, goal?: ActiveGoal) {
	const { contextEntries, historyEntries } = goalContractEntries(ctx);
	if (goal) {
		return hasGoalContextContract(contextEntries, goal)
			? undefined
			: createGoalContextContract(goal);
	}
	const hasHistory =
		hasGoalContextContractHistory(contextEntries) ||
		hasGoalContextContractHistory(historyEntries);
	if (!hasHistory || hasInactiveGoalContextContract(historyEntries)) return undefined;
	return createInactiveGoalContextContract();
}

export function hasGoalContextContractHistoryOn(ctx: StatusContext) {
	const { contextEntries, historyEntries } = goalContractEntries(ctx);
	return (
		hasGoalContextContractHistory(contextEntries) || hasGoalContextContractHistory(historyEntries)
	);
}

export function persistGoalOn(runtime: GoalRuntime, goal: ActiveGoal, force = false) {
	const details = runtime.getTerminalDetails();
	if (!isTerminalGoalStatus(goal.status) || details?.goalId !== goal.id) {
		runtime.clearTerminalDetails();
	}
	const now = Date.now();
	if (force || shouldPersistGoalState(goal, runtime.goalStatePersistence, now)) {
		runtime.pi.appendEntry(GOAL_STATE_ENTRY_TYPE, serializeGoalState(goal));
		runtime.goalStatePersistence = createGoalStatePersistenceCursor(goal, now);
	}
	const currentDetails = runtime.getTerminalDetails();
	runtime.publishGoalState(
		buildGoalStateSnapshot(goal, currentDetails?.summary, currentDetails?.reason),
	);
}

export function clearPersistedGoalOn(
	runtime: GoalRuntime,
	cwd: string,
	clearedGoal?: ActiveGoal,
	reason = "goal cleared",
) {
	runtime.pi.appendEntry(GOAL_STATE_ENTRY_TYPE, serializeGoalState(undefined));
	runtime.resetGoalPersistenceTracking();
	if (clearedGoal) {
		runtime.publishGoalState({
			goalId: clearedGoal.id,
			status: "cleared",
			reason,
		});
	}
	runtime.clearTerminalDetails();
	clearLegacyPersistedGoal(cwd);
}

export function clearActiveGoalStateOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	reason: string,
	releaseWorkflow: boolean,
) {
	const clearedGoal = runtime.activeGoal;
	runtime.clearGoalWaitTimer();
	runtime.cancelContinuationWork();
	runtime.clearGoalRecovery();
	runtime.clearBudgetWrapUp();
	runtime.clearStaleGoalToolCallBlock();
	runtime.activeGoal = undefined;
	runtime.legacyQueueState = undefined;
	clearPersistedGoalOn(runtime, ctx.cwd, clearedGoal, reason);
	ctx.ui.setStatus(STATUS_KEY, undefined);
	if (releaseWorkflow) runtime.releaseWorkflow();
	runtime.deactivateGoalTools();
}

export function showCompletionStatusOn(runtime: GoalRuntime, ctx: StatusContext) {
	runtime.clearCompletionStatusTimer();
	ctx.ui.setStatus(STATUS_KEY, "complete");
	runtime.completionStatusTimer = setTimeout(() => {
		runtime.completionStatusTimer = undefined;
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// Best-effort status clear; captured ctx may be stale after reload.
		}
	}, 8_000);
}

export function restoreGoalWaitTimerOn(runtime: GoalRuntime, ctx: StatusContext) {
	runtime.clearGoalWaitTimer();
	const goal = runtime.activeGoal;
	if (!runtime.ownsWorkflow(goal)) return false;
	const resumeAt = goal?.status === "active" ? goal.waiting?.resumeAt : undefined;
	if (!goal || resumeAt === undefined) return false;
	runtime.scheduleGoalWaitTimer(ctx, goal.id, resumeAt);
	return true;
}

export function scheduleGoalWaitTimerOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	goalId: string,
	wakeAt: number,
) {
	const generation = runtime.menuGeneration;
	runtime.scheduleRawGoalWaitTimer(wakeAt, () => {
		if (
			generation !== runtime.menuGeneration ||
			runtime.activeGoal?.id !== goalId ||
			!runtime.ownsWorkflow(runtime.activeGoal)
		) {
			return;
		}
		try {
			runtime.dispatchDueGoalWait(ctx);
		} catch (error) {
			notifyTerminal(ctx.ui, `Goal wait deadline failed: ${formatError(error)}`, "error");
		}
	});
}

export function scheduleContinuationDispatchOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	goalId: string,
) {
	runtime.clearContinuationDispatchTimer();
	const generation = runtime.menuGeneration;
	runtime.setContinuationDispatchTimer(
		setTimeout(() => {
			runtime.setContinuationDispatchTimer(undefined);
			if (
				generation !== runtime.menuGeneration ||
				runtime.activeGoal?.id !== goalId ||
				!runtime.ownsWorkflow(runtime.activeGoal)
			) {
				return;
			}
			runtime.dispatchContinuationIfSettled(ctx);
		}, 0),
	);
}

export async function sendOwnedGoalPromptOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	goalId: string,
	prompt: string,
	resetSafetyEpoch = true,
	isCurrent?: () => boolean,
) {
	if (runtime.activeGoal?.id !== goalId || !runtime.ownsWorkflow(runtime.activeGoal)) return false;
	const pending = runtime.rememberPendingGoalPrompt(goalId, prompt, resetSafetyEpoch);
	const sent = await sendPrompt(runtime.pi, ctx, pending.prompt, isCurrent);
	if (
		!sent ||
		(isCurrent && !isCurrent()) ||
		runtime.activeGoal?.id !== goalId ||
		!runtime.ownsWorkflow(runtime.activeGoal)
	) {
		runtime.pendingGoalPromptMarkers.delete(pending.marker);
		return false;
	}
	return true;
}

export function resetActiveSafetyEpochOn(runtime: GoalRuntime, ctx: StatusContext) {
	const goal = runtime.activeGoal;
	if (goal?.status !== "active") return false;
	runtime.activeGoal = resetGoalSafetyEpoch(goal);
	runtime.reclassifyAgentRunAsManual();
	runtime.persistGoal(runtime.activeGoal);
	runtime.updateStatus(ctx, runtime.activeGoal);
	return true;
}

export function canResumeIdleGoalOn(runtime: GoalRuntime, ctx: StatusContext) {
	return (
		ctx.isIdle?.() === true &&
		!hasPendingMessages(ctx) &&
		!runtime.agentRunGoalId &&
		!runtime.goalRecovery &&
		!runtime.continuationIntent &&
		!runtime.continuationDelivery &&
		runtime.pendingGoalPromptMarkers.size === 0
	);
}
