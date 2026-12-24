import { formatDuration, formatTokenCount, goalBudgetTokens } from "./accounting.js";
import { formatError, notifyTerminal, truncateNotification } from "./errors.js";
import { type ActiveGoal, GOAL_STOP_REASONS, type SafetyPauseCause } from "./persistence.js";
import type { GoalRuntime } from "./runtime.js";
import {
	abortCurrentTurn,
	BUDGET_WRAP_UP_MESSAGE_TYPE,
	BUDGET_WRAP_UP_PROMPT,
	EMPTY_RESPONSE_LIMIT,
	formatBudget,
	type GoalStopRequest,
	NO_PROGRESS_GUIDANCE,
	PROVIDER_RECOVERY_WAIT_DELAYS_MS,
	type StatusContext,
	type StoppedGoalStatus,
	transitionGoal,
} from "./runtime-state.js";
import { nextToolFreeRepeatState } from "./safety.js";

export function stopActiveGoalOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	request: GoalStopRequest,
) {
	const currentGoal = runtime.activeGoal;
	if (!currentGoal || currentGoal.id !== request.expectedGoalId) return undefined;

	runtime.clearGoalWaitTimer();
	let goal = currentGoal;
	let status: StoppedGoalStatus;
	let terminalReason: string | undefined;
	switch (request.kind) {
		case "explicit_pause":
			runtime.recordGoalUsage(goal, ctx);
			runtime.cancelContinuationWork();
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.clearBudgetWrapUp();
			runtime.blockStaleGoalToolCalls();
			abortCurrentTurn(ctx);
			status = "paused";
			break;
		case "budget_limit":
			runtime.cancelContinuationWork();
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.clearBudgetWrapUp();
			runtime.blockStaleGoalToolCalls();
			abortCurrentTurn(ctx);
			status = "budget_limited";
			terminalReason = request.reason;
			break;
		case "safety_pause":
			runtime.cancelContinuationWork();
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.clearBudgetWrapUp();
			runtime.blockStaleGoalToolCalls();
			if (request.abortTurn) {
				runtime.guardAbortGoalId = goal.id;
				abortCurrentTurn(ctx);
			}
			goal = { ...goal, safetyPauseCause: request.cause };
			status = "paused";
			terminalReason = request.reason;
			break;
		case "retry_exhausted":
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.cancelContinuationWork();
			runtime.clearBudgetWrapUp();
			runtime.blockStaleGoalToolCalls();
			status = "blocked";
			terminalReason = request.reason;
			break;
		case "tools_unavailable":
			if (request.recordUsage) runtime.recordGoalUsage(goal, ctx);
			runtime.cancelContinuationWork();
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.clearBudgetWrapUp();
			if (request.abortTurn) {
				runtime.blockStaleGoalToolCalls();
				abortCurrentTurn(ctx);
			} else {
				runtime.clearStaleGoalToolCallBlock();
			}
			status = "paused";
			break;
		case "blocker_report":
			runtime.recordGoalUsage(goal, ctx);
			runtime.cancelContinuationWork();
			runtime.clearBudgetWrapUp();
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.blockStaleGoalToolCalls();
			status = "blocked";
			terminalReason = request.reason;
			break;
		case "agent_interruption":
			runtime.clearGoalRecoveryForGoal(goal.id);
			runtime.cancelContinuationWork();
			runtime.clearBudgetWrapUp();
			runtime.blockStaleGoalToolCalls();
			abortCurrentTurn(ctx);
			status = request.status;
			terminalReason = request.reason;
			break;
		case "activation_rollback":
			goal = request.restoreGoal;
			if (request.abortTurn) abortCurrentTurn(ctx);
			runtime.blockStaleGoalToolCalls();
			status = "paused";
			break;
	}

	const stopReason =
		request.kind === "agent_interruption"
			? (request.cause ?? request.kind)
			: request.kind === "safety_pause" && request.cause === "checkpoint"
				? "checkpoint"
				: request.kind;
	runtime.activeGoal = { ...transitionGoal(goal, status), stopReason };
	if (terminalReason !== undefined) runtime.setTerminalReason(runtime.activeGoal.id, terminalReason);
	const stoppedGoal = runtime.activeGoal;
	runtime.persistGoal(stoppedGoal);
	if (request.kind !== "blocker_report") runtime.ensureInactiveGoalContextContract(ctx);
	if (runtime.activeGoal?.id === stoppedGoal.id && runtime.activeGoal.status === stoppedGoal.status) {
		runtime.updateStatus(ctx, stoppedGoal);
		runtime.releaseWorkflow();
		if (request.kind !== "budget_limit") runtime.deactivateGoalTools();
	}
	return stoppedGoal;
}

export function queueBudgetWrapUpOn(runtime: GoalRuntime, ctx: StatusContext, goal: ActiveGoal) {
	if (!runtime.ownsWorkflow(goal)) return false;
	if (!runtime.budgetWrapUp || runtime.budgetWrapUp.goalId !== goal.id) {
		runtime.budgetWrapUp = { goalId: goal.id, delivered: false };
	}
	if (runtime.budgetWrapUp.delivered) return true;
	runtime.budgetWrapUp.delivered = true;
	try {
		runtime.pi.sendMessage(
			{
				customType: BUDGET_WRAP_UP_MESSAGE_TYPE,
				content: BUDGET_WRAP_UP_PROMPT,
				display: true,
				details: { goalId: goal.id },
			},
			{ deliverAs: "steer" },
		);
		return true;
	} catch (error) {
		runtime.budgetWrapUp.delivered = false;
		notifyTerminal(ctx.ui, `Goal budget wrap-up failed: ${formatError(error)}`, "error");
		return false;
	}
}

export function limitActiveGoalForBudgetOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	sendWrapUp: boolean,
) {
	const goal = runtime.activeGoal;
	if (
		goal?.status !== "active" ||
		goal.tokenBudget === undefined ||
		goalBudgetTokens(goal) < goal.tokenBudget
	) {
		return false;
	}

	const stoppedGoal = runtime.stopActiveGoal(ctx, {
		kind: "budget_limit",
		expectedGoalId: goal.id,
		reason: `token budget reached (${formatBudget(goal)})`,
	});
	if (!stoppedGoal) return false;
	notifyTerminal(ctx.ui, `Goal token budget reached: ${formatBudget(stoppedGoal)}`, "warning");
	if (sendWrapUp) {
		if (!runtime.queueBudgetWrapUp(ctx, stoppedGoal)) runtime.deactivateGoalTools();
	} else {
		runtime.deactivateGoalTools();
	}
	return true;
}

export function recordAutomaticTurnOn(runtime: GoalRuntime, ctx: StatusContext, message: unknown) {
	const goal = runtime.activeGoal;
	if (goal?.status !== "active" || !runtime.isAutomaticRunForGoal(goal.id)) return false;
	const candidate = message as { role?: unknown; stopReason?: unknown } | undefined;
	if (candidate?.role === "assistant" && candidate.stopReason === "aborted") return false;
	goal.automaticModelTurns = Math.min(Number.MAX_SAFE_INTEGER, goal.automaticModelTurns + 1);
	goal.checkpointWindowTurns = Math.min(
		Number.MAX_SAFE_INTEGER,
		(goal.checkpointWindowTurns ?? 0) + 1,
	);
	runtime.recordGoalUsage(goal, ctx);
	runtime.persistGoal(goal);
	runtime.updateStatus(ctx, goal);
	// Terminal errors need agent_end classification before a safety pause can
	// choose between usage_limited, blocked, or retryable cleanup.
	if (candidate?.role === "assistant" && candidate.stopReason === "error") return false;
	return runtime.enforceAutomaticTurnLimit(ctx, true) || runtime.enforceCheckpointGuardrail(ctx, true);
}

export function recordAutomaticRunProgressOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	goalId: string,
	messages: readonly unknown[],
	nonControlToolAttempted: boolean,
) {
	const goal = runtime.activeGoal;
	if (goal?.id !== goalId || goal.status !== "active") return false;
	const next = nextToolFreeRepeatState(goal, messages, nonControlToolAttempted);
	goal.toolFreeRepeatCount = next.toolFreeRepeatCount;
	goal.lastToolFreeOutputFingerprint = next.lastToolFreeOutputFingerprint;
	goal.emptyResponseCount = nonControlToolAttempted
		? 0
		: Math.min(Number.MAX_SAFE_INTEGER, (goal.emptyResponseCount ?? 0) + 1);
	runtime.persistGoal(goal);
	runtime.updateStatus(ctx, goal);
	if (goal.emptyResponseCount >= EMPTY_RESPONSE_LIMIT) {
		return runtime.pauseGoalForEmptyResponses(ctx);
	}
	const limit = runtime.settings.continuationLimits.noProgressTurns;
	if (limit === null || goal.toolFreeRepeatCount < limit) return false;
	if (!goal.noProgressWarningIssued) {
		goal.toolFreeRepeatCount = 0;
		goal.lastToolFreeOutputFingerprint = undefined;
		goal.noProgressWarningIssued = true;
		runtime.persistGoal(goal);
		runtime.updateStatus(ctx, goal);
		return runtime.requestContinuation(goal, NO_PROGRESS_GUIDANCE);
	}
	return runtime.pauseGoalForSafety(ctx, "no_progress", false);
}

export function enforceAutomaticTurnLimitOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	abortTurn: boolean,
) {
	const goal = runtime.activeGoal;
	const limit = runtime.settings.continuationLimits.automaticTurns;
	if (goal?.status !== "active" || limit === null || goal.automaticModelTurns < limit) {
		return false;
	}
	return runtime.pauseGoalForSafety(ctx, "continuation_limit", abortTurn);
}

export function enforceCheckpointGuardrailOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	abortTurn: boolean,
) {
	const goal = runtime.activeGoal;
	if (goal?.status !== "active") return false;
	const checkpoints = runtime.settings.checkpoints;
	const windowTurns = goal.checkpointWindowTurns ?? 0;
	const turnReached =
		goal.tokenBudget === undefined &&
		checkpoints.automaticTurns !== null &&
		windowTurns >= checkpoints.automaticTurns;
	const windowTokens = Math.max(0, goalBudgetTokens(goal) - (goal.checkpointTokenBaseline ?? 0));
	const tokenReached =
		goal.tokenBudget === undefined &&
		checkpoints.tokens !== null &&
		windowTokens >= checkpoints.tokens;
	if (!turnReached && !tokenReached) return false;
	const parts: string[] = [];
	if (turnReached) parts.push(`${windowTurns} automatic responses in this window`);
	if (tokenReached) parts.push(`${formatTokenCount(windowTokens)} tokens in this window`);
	const stoppedGoal = runtime.stopActiveGoal(ctx, {
		kind: "safety_pause",
		expectedGoalId: goal.id,
		cause: "checkpoint",
		abortTurn,
		reason: `${GOAL_STOP_REASONS.checkpoint} (${parts.join(", ")})`,
	});
	if (!stoppedGoal) return false;
	notifyTerminal(
		ctx.ui,
		`Soft checkpoint reached (${parts.join(", ")}; ${formatTokenCount(goalBudgetTokens(stoppedGoal))} total tokens, iteration ${stoppedGoal.iteration}). Run /goal resume to continue with a fresh window, /goal edit <objective> to adjust, or /goal pause / /goal clear to stop.`,
		"warning",
	);
	return true;
}

export function enforceNoProgressLimitOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	abortTurn = false,
) {
	const goal = runtime.activeGoal;
	const limit = runtime.settings.continuationLimits.noProgressTurns;
	if (goal?.status !== "active" || limit === null || goal.toolFreeRepeatCount < limit) {
		return false;
	}
	if (!goal.noProgressWarningIssued) {
		goal.toolFreeRepeatCount = 0;
		goal.lastToolFreeOutputFingerprint = undefined;
		goal.noProgressWarningIssued = true;
		runtime.persistGoal(goal);
		runtime.updateStatus(ctx, goal);
		return runtime.requestContinuation(goal, NO_PROGRESS_GUIDANCE);
	}
	return runtime.pauseGoalForSafety(ctx, "no_progress", abortTurn);
}

export function pauseGoalForEmptyResponsesOn(runtime: GoalRuntime, ctx: StatusContext) {
	const goal = runtime.activeGoal;
	if (goal?.status !== "active") return false;
	const stoppedGoal = runtime.stopActiveGoal(ctx, {
		kind: "agent_interruption",
		cause: "empty_responses",
		expectedGoalId: goal.id,
		status: "paused",
		reason: GOAL_STOP_REASONS.empty_responses,
	});
	if (!stoppedGoal) return false;
	notifyTerminal(
		ctx.ui,
		"Goal paused after three consecutive automatic continuations performed no operation. Progress is saved; open /goal to review and continue.",
		"warning",
	);
	return true;
}

export function pauseGoalForSafetyOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	cause: SafetyPauseCause,
	abortTurn: boolean,
) {
	const goal = runtime.activeGoal;
	if (goal?.status !== "active") return false;
	const automaticLimit = runtime.settings.continuationLimits.automaticTurns;
	const count =
		cause === "continuation_limit"
			? `${goal.automaticModelTurns} of ${automaticLimit ?? "Unlimited"} automatic model responses`
			: `no progress across ${goal.toolFreeRepeatCount} automatic runs`;
	const stoppedGoal = runtime.stopActiveGoal(ctx, {
		kind: "safety_pause",
		expectedGoalId: goal.id,
		cause,
		abortTurn,
		reason: `${cause} (${count}; ${formatTokenCount(goal.tokensUsed)} tokens)`,
	});
	if (!stoppedGoal) return false;
	notifyTerminal(
		ctx.ui,
		cause === "continuation_limit"
			? `Automatic-work limit reached: ${stoppedGoal.automaticModelTurns} of ${automaticLimit} responses. Goal progress is saved with ${formatTokenCount(stoppedGoal.tokensUsed)} cumulative tokens. Open /goal to review and continue.`
			: `Goal paused: ${count}; ${formatTokenCount(stoppedGoal.tokensUsed)} cumulative tokens. Open /goal to review and continue.`,
		"warning",
	);
	return true;
}

export function finalizeSettledRecoveryOn(runtime: GoalRuntime, ctx: StatusContext) {
	const recovery = runtime.goalRecovery;
	if (!recovery) return false;
	runtime.goalRecovery = undefined;
	const goal = runtime.activeGoal;
	if (goal?.id !== recovery.goalId || goal.status !== "active" || !runtime.ownsWorkflow(goal)) {
		return false;
	}
	const details = recovery.errorMessage ? `: ${truncateNotification(recovery.errorMessage)}` : "";
	if (recovery.kind === "provider_retry") {
		const attempts = goal.providerRecoveryWaitAttempts ?? 0;
		const delayMs = PROVIDER_RECOVERY_WAIT_DELAYS_MS[attempts];
		if (delayMs !== undefined) {
			goal.providerRecoveryWaitAttempts = attempts + 1;
			runtime.persistGoal(goal);
			const waitingGoal = runtime.enterGoalWait(ctx, goal.id, {
				reason: `Provider recovery exhausted; automatic retry ${attempts + 1} of ${PROVIDER_RECOVERY_WAIT_DELAYS_MS.length} scheduled`,
				resumeAt: Date.now() + delayMs,
			});
			if (!waitingGoal) return false;
			notifyTerminal(
				ctx.ui,
				`Provider recovery stopped${details}. Goal will retry automatically in ${formatDuration(delayMs / 1_000)} (${attempts + 1} of ${PROVIDER_RECOVERY_WAIT_DELAYS_MS.length}); user input or /goal pause cancels the wait.`,
				"warning",
			);
			return true;
		}
		const stoppedGoal = runtime.stopActiveGoal(ctx, {
			kind: "agent_interruption",
			cause: "provider_retry_exhausted",
			expectedGoalId: goal.id,
			status: "paused",
			reason: GOAL_STOP_REASONS.provider_retry_exhausted,
		});
		if (!stoppedGoal) return false;
		notifyTerminal(
			ctx.ui,
			`Goal paused after three scheduled provider-recovery waits were exhausted${details}. Check the connection and run /goal resume.`,
			"warning",
		);
		return true;
	}
	const stoppedGoal = runtime.stopActiveGoal(ctx, {
		kind: "retry_exhausted",
		expectedGoalId: goal.id,
		reason: `agent error after retries${details}`,
	});
	if (!stoppedGoal) return false;
	notifyTerminal(
		ctx.ui,
		`Goal blocked after agent error retries were exhausted${details}. Resolve the blocker or run /goal resume to retry.`,
		"warning",
	);
	return true;
}

export function pauseGoalForUnavailableToolsOn(
	runtime: GoalRuntime,
	ctx: StatusContext,
	abortTurn = true,
	recordUsage = true,
) {
	const goal = runtime.activeGoal;
	if (goal?.status !== "active") return false;
	const stoppedGoal = runtime.stopActiveGoal(ctx, {
		kind: "tools_unavailable",
		expectedGoalId: goal.id,
		abortTurn,
		recordUsage,
	});
	if (!stoppedGoal) return false;
	notifyTerminal(
		ctx.ui,
		"Goal tools are unavailable, so the active goal was paused. Restore the tools and run /goal resume.",
		"warning",
	);
	return true;
}
