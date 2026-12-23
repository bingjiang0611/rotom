import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { currentTokenTotal } from "./accounting.js";
import { notifyTerminal } from "./errors.js";
import {
	GOAL_CONTRACT_MESSAGE_TYPE,
	isGoalContextContract,
	reconcileGoalContextContract,
	reconcileInactiveGoalContextContract,
} from "./goal-contract.js";
import type { ActiveGoal } from "./persistence.js";
import type { GoalRunController } from "./run-protocol.js";
import {
	type AssistantMessageLike,
	abortCurrentTurn,
	blocksStaleGoalToolCalls,
	findFinalAssistantMessage,
	type GoalRuntime,
	incrementGoal,
	isGoalContextOverflow,
	isRetryableGoalInterruption,
	isTerminalProviderGoalInterruption,
	isUsageLimitedGoalInterruption,
	resetGoalSafetyEpoch,
	type StatusContext,
	truncateNotification,
} from "./runtime.js";
import { hasAssistantNonControlToolCall } from "./safety.js";
import {
	type GoalLifecycleOptions,
	registerGoalSessionLifecycle,
} from "./session-lifecycle.js";
import { countsAsGoalWork } from "./tool-policy.js";

export function registerGoalLifecycle(
	pi: ExtensionAPI,
	runtime: GoalRuntime,
	runController: GoalRunController,
	options: GoalLifecycleOptions = {},
) {
	registerGoalSessionLifecycle(pi, runtime, runController, options);

	pi.on("input", (event, ctx) => {
		if (event.source === "extension") {
			if (
				runtime.consumeCancelledGoalPrompt(event.text) ||
				runtime.consumeCancelledContinuationPrompt(event.text) ||
				runtime.consumeStaleOwnedGoalPrompt(event.text)
			) {
				return { action: "handled" as const };
			}
			// Streaming input is queued before its model work starts. Keep owned
			// markers pending for message_start, and track non-goal delivery mode so a
			// steer cannot consume a later follow-up's cleanup protection.
			if (runtime.acceptOwnedInputBoundary(event.text)) return;
			runtime.invalidateExecution();
			runtime.supersedeOwnedInputCollision(event.text);
			if (runtime.activeGoal?.waiting) runtime.clearGoalWait(ctx, runtime.activeGoal.id);
			if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
				runtime.noteQueuedNonGoalInput(event.text, event.streamingBehavior);
			}
			runtime.clearGoalRecovery();
			return;
		}
		if (/^\/goal(?:\s|$)/u.test(event.text.trimStart())) return;
		runtime.invalidateExecution();
		if (runtime.activeGoal?.waiting) runtime.clearGoalWait(ctx, runtime.activeGoal.id);
		if (event.streamingBehavior === "followUp") {
			runtime.noteQueuedNonGoalInput(event.text, "followUp", true);
			return;
		}
		if (event.streamingBehavior === "steer") {
			runtime.noteQueuedNonGoalInput(event.text, "steer");
		}
		runtime.clearGoalRecovery();
		runtime.clearBudgetWrapUp();
		runtime.clearStaleGoalToolCallBlock();
		runtime.resetActiveSafetyEpoch(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		const message = event.message as { role?: unknown; content?: unknown };
		if (
			message.role === "assistant" &&
			runtime.activeGoal?.status === "paused" &&
			runtime.guardAbortGoalId === runtime.activeGoal.id
		) {
			abortCurrentTurn(ctx);
			return;
		}
		if (message.role === "custom") {
			if (Reflect.get(message, "customType") === GOAL_CONTRACT_MESSAGE_TYPE) return;
			if (runtime.isActiveBudgetWrapUpMessage(message)) return;
			if (runtime.activeGoal?.waiting) runtime.clearGoalWait(ctx, runtime.activeGoal.id);
			if (runtime.guardAbortGoalId === runtime.activeGoal?.id) {
				runtime.guardAbortGoalId = undefined;
			}
			beginNonGoalFollowUp(ctx, false);
			return;
		}
		if (message.role !== "user") return;
		const prompt = Array.isArray(message.content)
			? message.content
					.filter(
						(part) => part && typeof part === "object" && Reflect.get(part, "type") === "text",
					)
					.map((part) => Reflect.get(part as object, "text"))
					.filter((text): text is string => typeof text === "string")
					.join("\n")
			: typeof message.content === "string"
				? message.content
				: "";
		const ownedPrompt = runtime.consumeOwnedGoalPrompt(prompt);
		const ownedPromptBoundary = runtime.hasOwnedPromptBoundary(prompt);
		const queuedNonGoalInput = runtime.consumeQueuedNonGoalInput(prompt, !ownedPromptBoundary);
		if (!ownedPrompt) {
			if (queuedNonGoalInput?.behavior === "followUp") {
				beginNonGoalFollowUp(ctx, queuedNonGoalInput.resetSafetyEpoch);
			}
			return;
		}
		if (
			runtime.activeGoal?.id !== ownedPrompt.goalId ||
			!runtime.ownsWorkflow(runtime.activeGoal)
		) {
			return;
		}
		if (runtime.agentRunGoalId !== undefined && runtime.agentRunGoalId !== ownedPrompt.goalId) {
			runtime.activeGoal.baselineTokens = Math.max(
				0,
				currentTokenTotal(ctx) - runtime.activeGoal.tokensUsed,
			);
		}
		runtime.beginAgentRun(ownedPrompt.goalId, "manual");
		if (ownedPrompt.resetSafetyEpoch) {
			runtime.activeGoal = resetGoalSafetyEpoch(runtime.activeGoal);
		}
		runtime.persistGoal(runtime.activeGoal);
		runtime.updateStatus(ctx, runtime.activeGoal);
	});

	pi.on("context", (event, ctx) => {
		const keptMessages = event.messages.filter((message) =>
			runtime.keepBudgetWrapUpMessage(message),
		);
		const hasGoalContractHistory =
			keptMessages.some(isGoalContextContract) || runtime.hasGoalContextContractHistory(ctx);
		const messages =
			runtime.activeGoal?.status === "active" && runtime.ownsWorkflow(runtime.activeGoal)
				? reconcileGoalContextContract(keptMessages, runtime.activeGoal)
				: hasGoalContractHistory
					? reconcileInactiveGoalContextContract(keptMessages)
					: keptMessages;
		if (
			runtime.activeGoal?.status === "paused" &&
			runtime.guardAbortGoalId === runtime.activeGoal.id
		) {
			// A current custom follow-up clears the guard at message_start. Otherwise,
			// context transformation aborts before the provider adapter receives the signal.
			abortCurrentTurn(ctx);
		}
		if (messages !== keptMessages || keptMessages.length !== event.messages.length) {
			return { messages: messages as typeof event.messages };
		}
	});

	pi.on("message_end", (event) => {
		const message = event.message;
		if (message.role !== "assistant") return;
		const calls = message.content.filter((block) => block.type === "toolCall");
		// Pi can dispatch siblings despite terminate:true. Terminal Goal controls
		// still reject the whole mixed batch before the first tool starts. Optional
		// goal_continue may coexist with ordinary work and only records next_action.
		runtime.mixedGoalControlBatch =
			runtime.ownsWorkflow() &&
			calls.length > 1 &&
			calls.some((call) => ["goal_complete", "goal_wait", "goal_blocked"].includes(call.name));
	});

	pi.on("tool_call", (event, ctx) => {
		if (runtime.mixedGoalControlBatch) {
			runtime.invalidateExecution();
			abortCurrentTurn(ctx);
			return {
				block: true,
				reason:
					"Goal lifecycle tools must be called alone; no tool in this mixed batch is authorized to execute.",
			};
		}
		if (countsAsGoalWork(event.toolName)) {
			runtime.markAgentToolAttempted();
		}
		if (
			runtime.activeGoal?.status === "budget_limited" &&
			runtime.budgetWrapUp?.goalId === runtime.activeGoal.id &&
			event.toolName !== "goal_complete"
		) {
			// A blocked tool result would normally trigger another model call. Abort the
			// wrap-up instead so a tool-seeking model cannot create an unbounded loop.
			abortCurrentTurn(ctx);
			return {
				block: true,
				reason: "Goal token budget is exhausted; only goal_complete is allowed during wrap-up.",
			};
		}
		if (!runtime.staleGoalToolCallsBlocked) return;
		if (!runtime.activeGoal || !blocksStaleGoalToolCalls(runtime.activeGoal.status)) {
			runtime.clearStaleGoalToolCallBlock();
			return;
		}
		// A blocked tool result would normally trigger another model call. Abort the
		// current turn so a tool-seeking model cannot create an unbounded loop that
		// burns provider quota while the goal is stopped.
		abortCurrentTurn(ctx);
		return {
			block: true,
			reason: "Blocked stale /goal tool call after the goal stopped or was interrupted.",
		};
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		if (
			runtime.activeGoal?.status === "budget_limited" &&
			runtime.budgetWrapUp?.goalId === runtime.activeGoal.id &&
			!runtime.budgetWrapUp.delivered
		) {
			runtime.queueBudgetWrapUp(ctx, runtime.activeGoal);
			return;
		}
		if (runtime.activeGoal?.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
			return;
		}

		// AgentSession persists assistant message_end before tool execution events,
		// so the completed assistant call's usage is authoritative at this boundary.
		if (!runtime.recordGoalUsage(runtime.activeGoal, ctx)) return;
		runtime.persistGoal(runtime.activeGoal);
		runtime.updateStatus(ctx, runtime.activeGoal);
		if (runtime.limitActiveGoalForBudget(ctx, true)) return;
		if (!runtime.goalToolsAvailable()) runtime.pauseGoalForUnavailableTools(ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		runtime.clearAgentRun();
		// Pi-owned retries emit agent_start directly. Reaching a normal prompt
		// boundary means cleanup no longer owns the next run, so the hard-cap guard
		// must not abort it.
		if (runtime.guardAbortGoalId) runtime.guardAbortGoalId = undefined;
		const prompt =
			event.messageType === "user"
				? event.prompt
				: typeof event.message.content === "string"
					? event.message.content
					: "";
		const goalPrompt = runtime.consumeOwnedGoalPrompt(prompt);
		const goalPromptGoalId = goalPrompt?.goalId;
		const continuationGoalId = goalPromptGoalId
			? undefined
			: runtime.markContinuationStarted(prompt);
		const ownedPromptGoalId = goalPromptGoalId ?? continuationGoalId;
		const ownedPromptBoundary = runtime.hasOwnedPromptBoundary(prompt);
		const activeBudgetWrapUp = runtime.hasActiveBudgetWrapUp();
		const activeGoalRecovery = runtime.hasActiveGoalRecovery();
		const queuedNonGoalInput = activeBudgetWrapUp
			? undefined
			: runtime.consumeQueuedNonGoalInput(
					prompt,
					!activeGoalRecovery && ownedPromptGoalId === undefined && !ownedPromptBoundary,
				);
		if (queuedNonGoalInput?.behavior === "followUp") {
			beginNonGoalFollowUp(ctx, queuedNonGoalInput.resetSafetyEpoch);
		}
		if (!ownedPromptGoalId && !ownedPromptBoundary) {
			runtime.supersedeOwnedInputCollision(prompt);
			if (runtime.activeGoal?.waiting) runtime.clearGoalWait(ctx, runtime.activeGoal.id);
		}
		if (runtime.activeGoal?.status === "active" && !runtime.ownsWorkflow(runtime.activeGoal)) {
			runtime.cancelContinuationWork();
			runtime.clearGoalRecovery();
			abortCurrentTurn(ctx);
			return;
		}
		const runOrigin = continuationGoalId
			? "automatic"
			: activeGoalRecovery && runtime.goalRecovery?.automaticOwner
				? "automatic"
				: "manual";
		if (activeBudgetWrapUp && runtime.activeGoal) {
			runtime.beginAgentRun(runtime.activeGoal.id, "manual");
			return goalContractBoundaryResult(ctx);
		}
		if (ownedPromptGoalId && ownedPromptGoalId !== runtime.activeGoal?.id) {
			runtime.beginAgentRun(ownedPromptGoalId, runOrigin);
			if (runtime.activeGoal?.status === "active" && !runtime.goalToolsAvailable()) {
				runtime.pauseGoalForUnavailableTools(ctx, false);
			}
			abortCurrentTurn(ctx);
			return;
		}
		if (runtime.activeGoal?.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
			return goalContractBoundaryResult(ctx);
		}
		runtime.beginAgentRun(runtime.activeGoal.id, runOrigin);
		if (!runtime.goalToolsAvailable()) {
			runtime.pauseGoalForUnavailableTools(ctx, ownedPromptGoalId !== undefined);
			return goalContractBoundaryResult(ctx);
		}
		if (goalPrompt?.resetSafetyEpoch && goalPromptGoalId === runtime.activeGoal.id) {
			runtime.activeGoal = resetGoalSafetyEpoch(runtime.activeGoal);
			runtime.persistGoal(runtime.activeGoal);
			runtime.updateStatus(ctx, runtime.activeGoal);
		}
		return goalContractBoundaryResult(ctx, runtime.activeGoal);
	});

	pi.on("agent_start", (_event, _ctx) => {
		const activeGoal = runtime.activeGoal;
		if (
			activeGoal &&
			runtime.guardAbortGoalId === activeGoal.id &&
			activeGoal.status === "paused"
		) {
			if (runtime.consumeQueuedNonGoalFollowUpForAgentStart()) {
				runtime.guardAbortGoalId = undefined;
				runtime.clearStaleGoalToolCallBlock();
				runtime.beginAgentRun(null, undefined);
			}
			// Unknown runs defer cleanup until their message/context boundary: custom
			// follow-ups have no input event, while bare recovery is aborted pre-provider.
			return;
		}
		runtime.beginRecoveryRunIfNeeded();
	});

	pi.on("turn_end", (event, ctx) => {
		runtime.recordAutomaticTurn(ctx, event.message);
		if (
			runtime.activeGoal?.status === "active" &&
			runtime.goalRecovery?.goalId === runtime.activeGoal.id &&
			event.message.role === "assistant" &&
			event.message.stopReason !== "error" &&
			event.message.stopReason !== "aborted"
		) {
			runtime.clearGoalRecoveryForGoal(runtime.activeGoal.id);
			runtime.persistGoal(runtime.activeGoal);
			runtime.updateStatus(ctx, runtime.activeGoal);
		}
		// Terminal Goal tools transition state synchronously, but their inactive contract
		// must wait until Pi has persisted the real tool result at this turn boundary.
		if (runtime.activeGoal?.status !== "active") {
			runtime.ensureInactiveGoalContextContract(ctx);
		}
	});

	pi.on("agent_end", (event, ctx) => {
		const run = runtime.finishAgentRun();
		if (run.goalId === null) return;
		if (!runtime.canRecordGoalUsage() && !runtime.hasActiveBudgetWrapUp()) return;
		if (run.goalId && run.goalId !== runtime.activeGoal?.id) return;
		if (!runtime.activeGoal) return;
		if (
			runtime.activeGoal.status === "budget_limited" &&
			runtime.budgetWrapUp?.goalId === runtime.activeGoal.id
		) {
			runtime.recordGoalUsage(runtime.activeGoal, ctx);
			runtime.persistGoal(runtime.activeGoal);
			runtime.updateStatus(ctx, runtime.activeGoal);
			runtime.clearBudgetWrapUp();
			return;
		}
		if (runtime.activeGoal.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
			return;
		}

		const goalId = runtime.activeGoal.id;
		const alreadyAwaitingContinuation = runtime.hasContinuationWorkForGoal(goalId);
		const finalAssistant = findFinalAssistantMessage(event.messages);

		if (!alreadyAwaitingContinuation) runtime.activeGoal = incrementGoal(runtime.activeGoal);
		runtime.recordGoalUsage(runtime.activeGoal, ctx);

		if (finalAssistant?.stopReason === "aborted") {
			runtime.clearGoalRecoveryForGoal(goalId);
			stopGoalAfterAgentEnd(ctx, runtime.activeGoal, finalAssistant, "paused");
			return;
		}

		if (finalAssistant?.stopReason === "error") {
			if (isRetryableGoalInterruption(finalAssistant)) {
				if (run.origin === "automatic" && runtime.enforceAutomaticTurnLimit(ctx, true)) return;
				if (runtime.enforceCheckpointGuardrail(ctx, false)) return;
				if (runtime.limitActiveGoalForBudget(ctx, false)) return;
				if (!runtime.goalToolsAvailable()) {
					runtime.pauseGoalForUnavailableTools(ctx);
					return;
				}
				runtime.goalRecovery = {
					goalId,
					kind: isGoalContextOverflow(finalAssistant) ? "compaction_retry" : "provider_retry",
					automaticOwner: run.origin === "automatic",
					errorMessage: finalAssistant.errorMessage,
				};
				runtime.activeGoal = { ...runtime.activeGoal, recovery: runtime.goalRecovery.kind };
				runtime.cancelContinuationWork();
				runtime.persistGoal(runtime.activeGoal);
				runtime.updateStatus(ctx, runtime.activeGoal);
				return;
			}
			runtime.clearGoalRecoveryForGoal(goalId);
			const usageLimited = isUsageLimitedGoalInterruption(finalAssistant);
			const terminalProvider = isTerminalProviderGoalInterruption(finalAssistant);
			stopGoalAfterAgentEnd(
				ctx,
				runtime.activeGoal,
				finalAssistant,
				usageLimited ? "usage_limited" : terminalProvider ? "paused" : "blocked",
				!usageLimited && terminalProvider ? "provider_terminal" : undefined,
			);
			return;
		}

		runtime.clearGoalRecoveryForGoal(goalId);
		runtime.resetProviderRecoveryWaitAttempts(goalId);

		if (runtime.limitActiveGoalForBudget(ctx, false)) return;
		if (runtime.enforceCheckpointGuardrail(ctx, false)) return;
		if (!runtime.goalToolsAvailable()) {
			runtime.pauseGoalForUnavailableTools(ctx);
			return;
		}
		if (
			run.origin === "automatic" &&
			runtime.recordAutomaticRunProgress(
				ctx,
				goalId,
				event.messages,
				run.toolAttempted || hasAssistantNonControlToolCall(event.messages),
			)
		) {
			return;
		}

		runtime.persistGoal(runtime.activeGoal);
		runtime.updateStatus(ctx, runtime.activeGoal);

		const currentGoal = runtime.activeGoal;
		if (!currentGoal || currentGoal.id !== goalId || currentGoal.status !== "active") return;
		if (currentGoal.waiting) return;
		runtime.requestContinuation(currentGoal, run.nextAction);
	});

	pi.on("agent_settled", (event, ctx) => {
		if (runtime.activeGoal?.status === "active" && !runtime.ownsWorkflow(runtime.activeGoal)) {
			runtime.cancelContinuationWork();
			runtime.clearGoalRecovery();
			runtime.clearSettledSafetyTracking();
			return;
		}
		if (event.aborted && runtime.activeGoal?.status === "active" && runtime.goalRecovery) {
			runtime.stopActiveGoal(ctx, {
				kind: "agent_interruption",
				expectedGoalId: runtime.activeGoal.id,
				status: "paused",
				reason: "Recovery cancelled; no automatic retry is pending.",
			});
		}
		runtime.finalizeSettledRecovery(ctx);
		const resumedWait = runtime.dispatchDueGoalWait(ctx);
		if (!resumedWait) runtime.dispatchContinuationIfSettled(ctx);
		runtime.clearSettledSafetyTracking();
	});

	function goalContractBoundaryResult(ctx: StatusContext, goal?: ActiveGoal) {
		const message = runtime.goalContextContractForPrompt(ctx, goal);
		return message ? { message } : undefined;
	}

	function beginNonGoalFollowUp(ctx: StatusContext, resetSafetyEpoch: boolean) {
		runtime.clearGoalRecovery();
		runtime.clearStaleGoalToolCallBlock();
		if (resetSafetyEpoch) runtime.clearBudgetWrapUp();
		const activeGoalId =
			runtime.activeGoal?.status === "active" ? runtime.activeGoal.id : undefined;
		runtime.beginAgentRun(activeGoalId ?? null, activeGoalId ? "manual" : undefined);
		if (resetSafetyEpoch && activeGoalId) runtime.resetActiveSafetyEpoch(ctx);
	}

	function stopGoalAfterAgentEnd(
		ctx: StatusContext,
		goal: ActiveGoal,
		assistant: AssistantMessageLike,
		status: "paused" | "blocked" | "usage_limited",
		cause?: "provider_terminal",
	) {
		const stoppedGoal = runtime.stopActiveGoal(ctx, {
			kind: "agent_interruption",
			...(cause ? { cause } : {}),
			expectedGoalId: goal.id,
			status,
			reason: assistant.errorMessage ?? `goal ${status} after agent interruption`,
		});
		if (!stoppedGoal) return;

		const details = assistant.errorMessage
			? ` (${truncateNotification(assistant.errorMessage)})`
			: "";
		if (status === "paused") {
			notifyTerminal(
				ctx.ui,
				cause === "provider_terminal"
					? `Goal paused after a terminal provider/auth/circuit-breaker error${details}. Fix the provider issue and run /goal resume to continue.`
					: `Goal paused after interruption${details}. Run /goal resume to continue.`,
				"warning",
			);
			return;
		}
		if (status === "usage_limited") {
			notifyTerminal(
				ctx.ui,
				`Goal stopped after provider usage limit${details}. Run /goal resume when usage is available.`,
				"warning",
			);
			return;
		}
		notifyTerminal(
			ctx.ui,
			`Goal blocked after agent error${details}. Resolve the blocker or run /goal resume to retry.`,
			"warning",
		);
	}
}
