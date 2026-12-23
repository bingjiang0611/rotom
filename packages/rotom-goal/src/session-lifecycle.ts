import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { notifyTerminal } from "./errors.js";
import { loadGoalStateFromSession } from "./persistence.js";
import type { GoalRunController } from "./run-protocol.js";
import { type GoalRuntime, resetGoalSafetyEpoch, STATUS_KEY, transitionGoal } from "./runtime.js";
import { DEFAULT_GOAL_SETTINGS, readGoalSettings } from "./settings.js";

const REMOVED_QUEUE_SETTING_WARNING =
	"Ordered goal queue has been removed. Use /goal edit to reprioritize an active objective, or start /goal <objectives> if no active goal exists.";
const REMOVED_PERSISTED_QUEUE_WARNING =
	"Ordered goal queue has been removed. Start /goal <objectives> to continue with one merged objective, or use /goal clear to discard the old queue state.";

export interface GoalLifecycleOptions {
	settingsPath?: string;
}

export function registerGoalSessionLifecycle(
	pi: ExtensionAPI,
	runtime: GoalRuntime,
	runController: GoalRunController,
	options: GoalLifecycleOptions = {},
) {
	pi.on("session_start", async (event, ctx) => {
		runtime.bindWorkflowSession(ctx.sessionManager);
		runtime.resetGoalPersistenceTracking();
		runtime.replaceMenuSession();
		runtime.clearCompletionStatusTimer();
		runtime.clearContinuationTracking();
		runtime.clearGoalWaitTimer();
		runtime.clearPendingGoalPrompts();
		runtime.clearAgentRun();
		runtime.guardAbortGoalId = undefined;
		runtime.clearGoalRecovery();
		runtime.clearBudgetWrapUp();
		runtime.clearStaleGoalToolCallBlock();
		runtime.legacyQueueState = undefined;
		runtime.legacyExperimentalGoalsSetting = false;
		runtime.clearTerminalDetails();
		const settingsResult = readGoalSettings(options.settingsPath);
		const loaded = loadGoalStateFromSession(ctx);
		runtime.settings =
			settingsResult.kind === "loaded" ? settingsResult.settings : DEFAULT_GOAL_SETTINGS;
		runtime.settingsLoadIssue = settingsResult.kind === "invalid" ? settingsResult : undefined;
		runtime.activeGoal = undefined;
		runtime.legacyQueueState = loaded.legacyQueueState;
		runtime.legacyExperimentalGoalsSetting =
			settingsResult.kind !== "invalid" && settingsResult.legacyExperimentalGoals;
		runController.bindSession(ctx);

		if (settingsResult.kind === "invalid") {
			notifyTerminal(
				ctx.ui,
				`pi-goal settings ignored: ${settingsResult.reason}. Using default settings.`,
				"warning",
			);
		}
		if (runtime.legacyExperimentalGoalsSetting && !runtime.legacyQueueState) {
			notifyTerminal(ctx.ui, REMOVED_QUEUE_SETTING_WARNING, "warning");
		}

		if (loaded.goal?.status === "active") {
			if (!runtime.acquireWorkflow()) {
				runtime.activeGoal = transitionGoal(loaded.goal, "paused");
				runtime.persistGoal(runtime.activeGoal);
				runtime.ensureInactiveGoalContextContract(ctx);
				runtime.updateStatus(ctx, runtime.activeGoal);
				runtime.deactivateGoalTools();
				notifyTerminal(
					ctx.ui,
					"Goal was paused during restore because another workflow is active in this session. Resume it after the other workflow ends.",
					"warning",
				);
				return;
			}
			runtime.activeGoal = loaded.goal;
			if (runtime.activeGoal.safetyResetPending) {
				// Resume/edit activation is persisted before its owned prompt starts. A
				// reload must commit that promised reset before enforcing the old limits.
				runtime.activeGoal = resetGoalSafetyEpoch(runtime.activeGoal);
			}
			runtime.recordGoalUsage(runtime.activeGoal, ctx);
			if (runtime.limitActiveGoalForBudget(ctx, false)) return;
			if (runtime.enforceAutomaticTurnLimit(ctx, false) || runtime.enforceNoProgressLimit(ctx)) {
				return;
			}
			if (!runtime.canActivateGoalTools()) {
				runtime.pauseGoalForUnavailableTools(ctx, false);
				return;
			}
			if (!runtime.activeGoal.waiting && !runtime.settings.resumeOnRestore) {
				runtime.stopActiveGoal(ctx, {
					kind: "agent_interruption",
					cause: "session_restored",
					expectedGoalId: runtime.activeGoal.id,
					status: "paused",
					reason: "Session restored with resumeOnRestore disabled. Use /goal resume to continue; saved plans are not replayed.",
				});
				return;
			}
			runtime.activateGoalTools();
			if (!runtime.goalToolsAvailable()) {
				runtime.pauseGoalForUnavailableTools(ctx, false);
				return;
			}
			if (!runtime.activeGoal.waiting) {
				runtime.persistGoal(runtime.activeGoal);
				runtime.ensureGoalContextContract(ctx, runtime.activeGoal);
				runtime.updateStatus(ctx, runtime.activeGoal);
				if (runtime.requestContinuation(runtime.activeGoal)) {
					runtime.scheduleContinuationDispatch(ctx, runtime.activeGoal.id);
				}
				return;
			}
			runtime.persistGoal(runtime.activeGoal);
			if (!runtime.ownsWorkflow(runtime.activeGoal)) return;
			const restoredGoalId = runtime.activeGoal.id;
			runtime.ensureGoalContextContract(ctx, runtime.activeGoal);
			if (
				runtime.activeGoal?.id !== restoredGoalId ||
				runtime.activeGoal.status !== "active" ||
				!runtime.ownsWorkflow(runtime.activeGoal)
			) {
				return;
			}
			runtime.updateStatus(ctx, runtime.activeGoal);
			runtime.restoreGoalWaitTimer(ctx);
			return;
		}

		runtime.activeGoal = loaded.goal;
		if (event?.reason === "startup" || event?.reason === "reload") {
			runtime.capturePinnedGoalTools();
		} else if (event?.reason) {
			runtime.deactivateGoalTools();
		}
		if (runtime.legacyQueueState) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			notifyTerminal(ctx.ui, REMOVED_PERSISTED_QUEUE_WARNING, "warning");
			return;
		}
		if (runtime.activeGoal) {
			runtime.persistGoal(runtime.activeGoal);
			runtime.ensureInactiveGoalContextContract(ctx);
			runtime.updateStatus(ctx, runtime.activeGoal);
		} else {
			runtime.ensureInactiveGoalContextContract(ctx);
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const shutdownSession = ctx.sessionManager;
		runController.unbindSession();
		runtime.closeMenuSession();
		runtime.clearGoalWaitTimer();
		if (runtime.activeGoal) {
			if (runtime.activeGoal.status === "active") {
				runtime.recordGoalUsage(runtime.activeGoal, ctx, false);
			}
			runtime.persistGoal(runtime.activeGoal, true);
		}
		runtime.clearContinuationTracking();
		runtime.clearPendingGoalPrompts();
		runtime.clearAgentRun();
		runtime.guardAbortGoalId = undefined;
		runtime.clearGoalRecovery();
		runtime.clearBudgetWrapUp();
		runtime.clearStaleGoalToolCallBlock();
		runtime.activeGoal = undefined;
		runtime.legacyQueueState = undefined;
		runtime.legacyExperimentalGoalsSetting = false;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		runtime.clearCompletionStatusTimer();
		runtime.clearTerminalDetails();
		runtime.clearPinnedGoalTools();
		runtime.releaseWorkflow();
		runtime.unbindWorkflowSession(shutdownSession);
	});

	pi.on("session_before_compact", (event, ctx) => {
		if (runtime.activeGoal?.status === "budget_limited") {
			if ((event as { willRetry?: boolean }).willRetry === true) return { cancel: true as const };
			return;
		}
		if (runtime.activeGoal?.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
			return;
		}
		const usageRecorded = runtime.recordGoalUsage(runtime.activeGoal, ctx);
		runtime.persistGoal(runtime.activeGoal, true);
		if (!usageRecorded) return;
		runtime.cancelContinuationWork();
		runtime.updateStatus(ctx, runtime.activeGoal);
		if (runtime.limitActiveGoalForBudget(ctx, false)) return { cancel: true as const };
	});

	pi.on("session_tree", (_event, ctx) => {
		runtime.resetGoalPersistenceTracking();
		if (runtime.activeGoal) runtime.updateStatus(ctx, runtime.activeGoal);
	});

	pi.on("session_compact", async (_event, ctx) => {
		runtime.resetGoalPersistenceTracking();
		if (runtime.activeGoal?.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
			runtime.clearGoalRecovery();
			return;
		}

		const restoredState = loadGoalStateFromSession(ctx);
		if (restoredState.goal?.id === runtime.activeGoal.id) {
			// Reloading compacted history is not a new session: the live host still
			// owns its pending retry. Persisted recovery metadata cannot grant it.
			runtime.activeGoal = {
				...restoredState.goal,
				recovery:
					runtime.goalRecovery?.goalId === restoredState.goal.id
						? runtime.goalRecovery.kind
						: undefined,
			};
		}
		const usageRecorded = runtime.recordGoalUsage(runtime.activeGoal, ctx);
		if (usageRecorded) {
			runtime.persistGoal(runtime.activeGoal, true);
			runtime.updateStatus(ctx, runtime.activeGoal);
		}
		if (runtime.limitActiveGoalForBudget(ctx, false)) return;
		runtime.ensureGoalContextContract(ctx, runtime.activeGoal);
		// Compaction is neither a successful model response nor a continuation
		// decision. In particular, threshold compaction after exhausted provider
		// retries must retain the failure until settlement pauses the Goal.
		// Native in-run work may continue; idle work requires explicit resume.
	});
}
