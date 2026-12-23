import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { updateGoalUsage } from "./accounting.js";
import type { ActiveGoal, LegacyQueueState, SafetyPauseCause } from "./persistence.js";
import type { GoalStatePersistenceCursor } from "./persistence.js";
import { GoalPromptTracker } from "./prompt-tracker.js";
import * as dispatch from "./runtime-dispatch.js";
import * as safety from "./runtime-safety.js";
import {
	type BudgetWrapUp,
	type CompletedGoalRun,
	type ContinuationTicket,
	formatStatus,
	type GoalRecovery,
	type GoalRunOrigin,
	type GoalSettingsRuntimeSnapshot,
	type GoalStateSnapshot,
	type GoalStopRequest,
	type GoalTerminalDetails,
	STATUS_KEY,
	type StatusContext,
} from "./runtime-state.js";
import {
	DEFAULT_GOAL_SETTINGS,
	type GoalSettings,
	type GoalSettingsLoadIssue,
} from "./settings.js";
import {
	activateGoalTools,
	assertGoalToolsAvailable,
	canActivateGoalTools,
	deactivateGoalTools,
	goalToolsAvailable,
	isGoalToolName,
} from "./tool-policy.js";
import { type GoalWait, GoalWaitTimer } from "./wait.js";
import { WorkflowMutex, type WorkflowMutexOwner } from "./workflow-mutex.js";

export type { AssistantMessageLike } from "./errors.js";
export {
	findFinalAssistantMessage,
	formatError,
	isGoalContextOverflow,
	isRetryableGoalInterruption,
	isTerminalProviderGoalInterruption,
	isUsageLimitedGoalInterruption,
	truncateNotification,
} from "./errors.js";
export type { GoalRecoveryKind } from "./persistence.js";
export {
	abortCurrentTurn,
	type BudgetWrapUp,
	blocksStaleGoalToolCalls,
	type CompletedGoalRun,
	type ContinuationTicket,
	createGoal,
	editedGoalStatus,
	formatBudget,
	formatStatus,
	GOAL_STATE_ENTRY_TYPE,
	type GoalRecovery,
	type GoalRunOrigin,
	type GoalSettingsRuntimeSnapshot,
	type GoalStateSnapshot,
	type GoalStateSnapshotStatus,
	type GoalStopRequest,
	goalIdRejectionReason,
	goalSummary,
	hasPendingMessages,
	incrementGoal,
	isContradictoryCompletionSummary,
	isResumableGoalStatus,
	isTerminalGoalStatus,
	MAX_GOAL_ID_LENGTH,
	nextGoalInstance,
	STATUS_KEY,
	type StatusContext,
	stoppedStatusLabel,
	transitionGoal,
} from "./runtime-state.js";
export { queueGoalSafetyReset, resetGoalSafetyEpoch } from "./safety.js";
export {
	GOAL_BLOCKED_TOOL,
	GOAL_COMPLETE_TOOL,
	GOAL_CONTINUE_TOOL,
	GOAL_TOOL_NAMES,
	GOAL_WAIT_TOOL,
} from "./tool-policy.js";

// One instance belongs to one extension factory. It owns mutable session state and
// coordinates workflow ownership, tool gating, timers, and persistence, delegating
// prompt-marker tracking, dispatch, safety transitions, and pure helpers to collaborators.
export class GoalRuntime {
	settings: GoalSettings = DEFAULT_GOAL_SETTINGS;
	settingsLoadIssue?: GoalSettingsLoadIssue;
	activeGoal?: ActiveGoal;
	goalStatePersistence?: GoalStatePersistenceCursor;
	private terminalDetails?: GoalTerminalDetails;
	private goalStateSink?: (snapshot: GoalStateSnapshot) => void;
	legacyQueueState?: LegacyQueueState;
	legacyExperimentalGoalsSetting = false;
	completionStatusTimer?: NodeJS.Timeout;
	private continuationDispatchTimer?: NodeJS.Timeout;
	private readonly goalWaitTimer = new GoalWaitTimer();
	goalWaitDeadlineRetry?: {
		goalId: string;
		resumeAt: number;
		retryAt?: number;
		exhausted: boolean;
	};
	continuationIntent?: ContinuationTicket;
	continuationDelivery?: ContinuationTicket;
	goalRecovery?: GoalRecovery;
	budgetWrapUp?: BudgetWrapUp;
	/** `null` marks a run that must not be charged to the active goal. */
	agentRunGoalId?: string | null;
	agentRunOrigin?: GoalRunOrigin;
	agentRunToolAttempted = false;
	continueAction?: string;
	mixedGoalControlBatch = false;
	guardAbortGoalId?: string;
	staleGoalToolCallsBlocked = false;
	menuGeneration = 0;
	menuController = new AbortController();

	private executionController = new AbortController();
	private readonly workflowMutex: WorkflowMutex;
	private workflowOwner?: WorkflowMutexOwner;
	private workflowSession?: object;
	private readonly pinnedGoalTools = new Set<string>();
	private readonly promptTracker = new GoalPromptTracker();

	readonly pi: ExtensionAPI;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
		this.workflowMutex = new WorkflowMutex(pi);
	}

	get executionSignal() {
		return this.executionController.signal;
	}

	get pendingGoalPromptMarkers() {
		return this.promptTracker.pendingGoalPromptMarkers;
	}

	get cancelledContinuationMarkers() {
		return this.promptTracker.cancelledContinuationMarkers;
	}

	replaceCancelledContinuationMarkers(entries: Array<[string, string]>) {
		this.promptTracker.cancelledContinuationMarkers = new Map(entries);
	}

	getTerminalDetails() {
		return this.terminalDetails;
	}

	setTerminalDetailsSnapshot(details: GoalTerminalDetails | undefined) {
		this.terminalDetails = details;
	}

	invalidateExecution() {
		this.continueAction = undefined;
		this.executionController.abort();
		this.executionController = new AbortController();
	}

	acceptContinuation(goalId: string, nextAction: string): boolean {
		if (
			this.activeGoal?.id !== goalId ||
			this.agentRunGoalId !== goalId ||
			!this.ownsWorkflow() ||
			this.activeGoal.waiting ||
			this.continueAction
		) {
			return false;
		}
		this.continueAction = nextAction;
		this.activeGoal.lastContinuationAction = nextAction;
		this.persistGoal(this.activeGoal);
		return true;
	}

	goalToolsAvailable() {
		return goalToolsAvailable(this.pi);
	}

	canActivateGoalTools() {
		return canActivateGoalTools(this.pi);
	}

	activateGoalTools() {
		return activateGoalTools(this.pi);
	}

	deactivateGoalTools() {
		deactivateGoalTools(this.pi, this.pinnedGoalTools);
	}

	capturePinnedGoalTools() {
		this.pinnedGoalTools.clear();
		for (const name of this.pi.getActiveTools()) {
			if (isGoalToolName(name)) this.pinnedGoalTools.add(name);
		}
	}

	clearPinnedGoalTools() {
		this.pinnedGoalTools.clear();
	}

	assertGoalToolsAvailable() {
		assertGoalToolsAvailable(this.pi);
	}

	bindWorkflowSession(session: object) {
		this.invalidateExecution();
		this.workflowSession = session;
		this.workflowOwner = undefined;
		this.workflowMutex.bindSession(session);
	}

	unbindWorkflowSession(session: object) {
		if (this.workflowSession !== session) return;
		this.workflowMutex.unbindSession(session);
		this.workflowOwner = undefined;
		this.workflowSession = undefined;
	}

	acquireWorkflow(session?: unknown) {
		if (session && typeof session === "object" && this.workflowSession !== session) {
			this.bindWorkflowSession(session);
		}
		if (this.workflowMutex.isOwner(this.workflowOwner)) return true;
		const owner = this.workflowMutex.acquire();
		if (!owner) return false;
		this.workflowOwner = owner;
		return true;
	}

	ownsWorkflow(goal: ActiveGoal | undefined = this.activeGoal) {
		return goal?.status === "active" && this.workflowMutex.isOwner(this.workflowOwner);
	}

	releaseWorkflow() {
		this.invalidateExecution();
		const owner = this.workflowOwner;
		this.workflowMutex.release(owner);
		if (!this.workflowMutex.isOwner(owner)) this.workflowOwner = undefined;
	}

	hasLegacyQueueInterface() {
		return this.legacyExperimentalGoalsSetting || this.legacyQueueState !== undefined;
	}

	setGoalStateSink(sink: ((snapshot: GoalStateSnapshot) => void) | undefined) {
		this.goalStateSink = sink;
	}

	publishGoalState(snapshot: GoalStateSnapshot) {
		try {
			this.goalStateSink?.(snapshot);
		} catch {
			// Protocol publication must not interrupt canonical Goal persistence.
		}
	}

	replaceMenuSession() {
		this.menuGeneration += 1;
		this.menuController.abort(new DOMException("Goal session replaced", "AbortError"));
		this.menuController = new AbortController();
	}

	closeMenuSession() {
		this.menuGeneration += 1;
		this.menuController.abort(new DOMException("Goal session shut down", "AbortError"));
	}

	canRecordGoalUsage(goalId?: string) {
		return (
			this.agentRunGoalId !== null &&
			(goalId === undefined || this.agentRunGoalId === undefined || this.agentRunGoalId === goalId)
		);
	}

	hasActiveBudgetWrapUp() {
		return (
			this.activeGoal?.status === "budget_limited" &&
			this.budgetWrapUp?.goalId === this.activeGoal.id &&
			this.budgetWrapUp.delivered
		);
	}

	hasActiveGoalRecovery() {
		return Boolean(this.activeGoal && this.goalRecovery?.goalId === this.activeGoal.id);
	}

	beginAgentRun(goalId: string | null | undefined, origin: GoalRunOrigin | undefined) {
		this.invalidateExecution();
		this.agentRunGoalId = goalId;
		this.agentRunOrigin = origin;
		this.agentRunToolAttempted = false;
	}

	beginRecoveryRunIfNeeded() {
		if (this.agentRunGoalId !== undefined || !this.activeGoal) return;
		const recovery = this.goalRecovery;
		if (!recovery || recovery.goalId !== this.activeGoal.id) return;
		this.beginAgentRun(recovery.goalId, recovery.automaticOwner ? "automatic" : "manual");
	}

	markAgentToolAttempted() {
		if (this.agentRunGoalId !== undefined) this.agentRunToolAttempted = true;
	}

	finishAgentRun(): CompletedGoalRun {
		const run = {
			goalId: this.agentRunGoalId,
			origin: this.agentRunOrigin,
			toolAttempted: this.agentRunToolAttempted,
			nextAction: this.continueAction,
		};
		this.clearAgentRun();
		return run;
	}

	clearAgentRun() {
		this.mixedGoalControlBatch = false;
		this.invalidateExecution();
		this.agentRunGoalId = undefined;
		this.agentRunOrigin = undefined;
		this.agentRunToolAttempted = false;
	}

	reclassifyAgentRunAsManual() {
		if (this.agentRunGoalId !== undefined) this.agentRunOrigin = "manual";
	}

	isAutomaticRunForGoal(goalId: string) {
		return this.agentRunGoalId === goalId && this.agentRunOrigin === "automatic";
	}

	recordGoalUsage(
		goal: ActiveGoal,
		ctx: StatusContext,
		checkpointActiveTime = goal.status === "active" && !goal.waiting,
	) {
		if (!this.canRecordGoalUsage(goal.id)) return false;
		updateGoalUsage(goal, ctx, checkpointActiveTime);
		return true;
	}

	requestContinuation(goal: ActiveGoal, nextAction?: string) {
		return dispatch.requestContinuationOn(this, goal, nextAction);
	}

	dispatchContinuationIfSettled(ctx: StatusContext) {
		return dispatch.dispatchContinuationIfSettledOn(this, ctx);
	}

	hasContinuationWorkForGoal(goalId: string) {
		return (
			this.continuationIntent?.goalId === goalId || this.continuationDelivery?.goalId === goalId
		);
	}

	enterGoalWait(ctx: StatusContext, goalId: string, waiting: GoalWait) {
		return dispatch.enterGoalWaitOn(this, ctx, goalId, waiting);
	}

	clearGoalWait(ctx: StatusContext, goalId: string) {
		return dispatch.clearGoalWaitOn(this, ctx, goalId);
	}

	restoreGoalWaitTimer(ctx: StatusContext) {
		return dispatch.restoreGoalWaitTimerOn(this, ctx);
	}

	dispatchDueGoalWait(ctx: StatusContext) {
		return dispatch.dispatchDueGoalWaitOn(this, ctx);
	}

	clearGoalWaitTimerOnly() {
		this.goalWaitTimer.clear();
	}

	clearGoalWaitTimer() {
		this.goalWaitTimer.clear();
		this.goalWaitDeadlineRetry = undefined;
	}

	scheduleRawGoalWaitTimer(wakeAt: number, callback: () => void) {
		this.goalWaitTimer.schedule(wakeAt, callback);
	}

	scheduleGoalWaitTimer(ctx: StatusContext, goalId: string, wakeAt: number) {
		dispatch.scheduleGoalWaitTimerOn(this, ctx, goalId, wakeAt);
	}

	updateStatus(ctx: StatusContext, goal: ActiveGoal) {
		this.clearCompletionStatusTimer();
		ctx.ui.setStatus(
			STATUS_KEY,
			formatStatus(goal, this.settings.continuationLimits.automaticTurns),
		);
	}

	stopActiveGoal(ctx: StatusContext, request: GoalStopRequest) {
		return safety.stopActiveGoalOn(this, ctx, request);
	}

	blockStaleGoalToolCalls() {
		this.staleGoalToolCallsBlocked = true;
	}

	clearStaleGoalToolCallBlock() {
		this.staleGoalToolCallsBlocked = false;
	}

	clearGoalRecovery() {
		this.goalRecovery = undefined;
		if (this.activeGoal?.recovery) this.activeGoal = { ...this.activeGoal, recovery: undefined };
	}

	clearBudgetWrapUp() {
		const hadWrapUp = this.budgetWrapUp !== undefined;
		this.budgetWrapUp = undefined;
		if (hadWrapUp && this.activeGoal?.status !== "active") {
			this.deactivateGoalTools();
		}
	}

	setCompletionSummary(goalId: string, summary: string) {
		this.terminalDetails = { goalId, summary };
	}

	setTerminalReason(goalId: string, reason: string) {
		this.terminalDetails = { goalId, reason };
	}

	clearTerminalDetails() {
		this.terminalDetails = undefined;
	}

	isActiveBudgetWrapUpMessage(message: unknown) {
		return dispatch.isActiveBudgetWrapUpMessageOn(this, message);
	}

	keepBudgetWrapUpMessage(message: unknown) {
		return dispatch.keepBudgetWrapUpMessageOn(this, message);
	}

	queueBudgetWrapUp(ctx: StatusContext, goal: ActiveGoal) {
		return safety.queueBudgetWrapUpOn(this, ctx, goal);
	}

	limitActiveGoalForBudget(ctx: StatusContext, sendWrapUp: boolean) {
		return safety.limitActiveGoalForBudgetOn(this, ctx, sendWrapUp);
	}

	recordAutomaticTurn(ctx: StatusContext, message: unknown) {
		return safety.recordAutomaticTurnOn(this, ctx, message);
	}

	recordAutomaticRunProgress(
		ctx: StatusContext,
		goalId: string,
		messages: readonly unknown[],
		nonControlToolAttempted: boolean,
	) {
		return safety.recordAutomaticRunProgressOn(
			this,
			ctx,
			goalId,
			messages,
			nonControlToolAttempted,
		);
	}

	enforceAutomaticTurnLimit(ctx: StatusContext, abortTurn: boolean) {
		return safety.enforceAutomaticTurnLimitOn(this, ctx, abortTurn);
	}

	enforceCheckpointGuardrail(ctx: StatusContext, abortTurn: boolean) {
		return safety.enforceCheckpointGuardrailOn(this, ctx, abortTurn);
	}

	enforceNoProgressLimit(ctx: StatusContext, abortTurn = false) {
		return safety.enforceNoProgressLimitOn(this, ctx, abortTurn);
	}

	pauseGoalForEmptyResponses(ctx: StatusContext) {
		return safety.pauseGoalForEmptyResponsesOn(this, ctx);
	}

	pauseGoalForSafety(ctx: StatusContext, cause: SafetyPauseCause, abortTurn: boolean) {
		return safety.pauseGoalForSafetyOn(this, ctx, cause, abortTurn);
	}

	resetActiveSafetyEpoch(ctx: StatusContext) {
		return dispatch.resetActiveSafetyEpochOn(this, ctx);
	}

	finalizeSettledRecovery(ctx: StatusContext) {
		return safety.finalizeSettledRecoveryOn(this, ctx);
	}

	clearSettledSafetyTracking() {
		this.guardAbortGoalId = undefined;
		this.promptTracker.clearSettledTracking();
		this.clearAgentRun();
	}

	clearGoalRecoveryForGoal(goalId: string) {
		if (this.goalRecovery?.goalId === goalId) this.goalRecovery = undefined;
		if (this.activeGoal?.id === goalId && this.activeGoal.recovery) {
			this.activeGoal = { ...this.activeGoal, recovery: undefined };
		}
	}

	resetProviderRecoveryWaitAttempts(goalId: string) {
		if (
			this.activeGoal?.id !== goalId ||
			(this.activeGoal.providerRecoveryWaitAttempts ?? 0) === 0
		) {
			return false;
		}
		this.activeGoal = { ...this.activeGoal, providerRecoveryWaitAttempts: 0 };
		return true;
	}

	canResumeIdleGoal(ctx: StatusContext) {
		return dispatch.canResumeIdleGoalOn(this, ctx);
	}

	clearContinuationTracking() {
		this.clearContinuationDispatchTimer();
		this.continuationIntent = undefined;
		this.continuationDelivery = undefined;
		this.promptTracker.clearContinuationMarkers();
	}

	clearPendingGoalPrompts() {
		this.promptTracker.clearPendingGoalPrompts();
	}

	ensureGoalContextContract(ctx: StatusContext, goal: ActiveGoal) {
		const contract = this.goalContextContractForPrompt(ctx, goal);
		if (contract) this.pi.sendMessage(contract, { triggerTurn: false });
	}

	ensureInactiveGoalContextContract(ctx: StatusContext) {
		const contract = this.goalContextContractForPrompt(ctx);
		if (contract) this.pi.sendMessage(contract, { triggerTurn: false });
	}

	goalContextContractForPrompt(ctx: StatusContext, goal?: ActiveGoal) {
		return dispatch.goalContextContractForPromptOn(ctx, goal);
	}

	hasGoalContextContractHistory(ctx: StatusContext) {
		return dispatch.hasGoalContextContractHistoryOn(ctx);
	}

	rememberPendingGoalPrompt(goalId: string, prompt: string, resetSafetyEpoch: boolean) {
		return this.promptTracker.rememberPendingGoalPrompt(goalId, prompt, resetSafetyEpoch);
	}

	sendOwnedGoalPrompt(
		ctx: StatusContext,
		goalId: string,
		prompt: string,
		resetSafetyEpoch = true,
		isCurrent?: () => boolean,
	) {
		return dispatch.sendOwnedGoalPromptOn(this, ctx, goalId, prompt, resetSafetyEpoch, isCurrent);
	}

	cancelContinuationWork() {
		this.invalidateExecution();
		this.clearContinuationDispatchTimer();
		if (this.continuationDelivery) {
			this.promptTracker.rememberCancelledContinuationMarker(this.continuationDelivery);
		}
		this.continuationIntent = undefined;
		this.continuationDelivery = undefined;
	}

	setContinuationDispatchTimer(timer: NodeJS.Timeout | undefined) {
		this.continuationDispatchTimer = timer;
	}

	scheduleContinuationDispatch(ctx: StatusContext, goalId: string) {
		dispatch.scheduleContinuationDispatchOn(this, ctx, goalId);
	}

	clearContinuationDispatchTimer() {
		if (!this.continuationDispatchTimer) return;
		clearTimeout(this.continuationDispatchTimer);
		this.continuationDispatchTimer = undefined;
	}

	consumeCancelledGoalPrompt(prompt: string) {
		return this.promptTracker.consumeCancelledGoalPrompt(prompt);
	}

	consumeCancelledContinuationPrompt(prompt: string) {
		return this.promptTracker.consumeCancelledContinuationPrompt(prompt);
	}

	acceptOwnedInputBoundary(prompt: string) {
		return this.promptTracker.acceptOwnedInputBoundary(prompt, this.continuationDelivery);
	}

	supersedeOwnedInputCollision(prompt: string) {
		this.promptTracker.supersedeOwnedInputCollision(
			prompt,
			this.continuationIntent,
			this.continuationDelivery,
			() => this.cancelContinuationWork(),
		);
	}

	hasOwnedPromptBoundary(prompt: string) {
		return this.promptTracker.hasOwnedPromptBoundary(prompt, this.continuationDelivery);
	}

	consumeStaleOwnedGoalPrompt(prompt: string) {
		return this.promptTracker.consumeStaleOwnedGoalPrompt(prompt, this.activeGoal);
	}

	noteQueuedNonGoalInput(prompt: string, behavior: "steer" | "followUp", resetSafetyEpoch = false) {
		this.promptTracker.noteQueuedNonGoalInput(prompt, behavior, resetSafetyEpoch);
	}

	consumeQueuedNonGoalInput(prompt: string, allowDeliveryFallback = true) {
		return this.promptTracker.consumeQueuedNonGoalInput(prompt, allowDeliveryFallback);
	}

	consumeQueuedNonGoalFollowUpForAgentStart() {
		return this.promptTracker.consumeQueuedNonGoalFollowUpForAgentStart();
	}

	markContinuationStarted(prompt: string) {
		return this.promptTracker.markContinuationStarted(
			prompt,
			this.continuationDelivery,
			() => {
				this.continuationDelivery = undefined;
			},
			() => this.cancelContinuationWork(),
		);
	}

	consumeOwnedGoalPrompt(prompt: string) {
		return this.promptTracker.consumeOwnedGoalPrompt(prompt);
	}

	persistGoal(goal: ActiveGoal, force = false) {
		dispatch.persistGoalOn(this, goal, force);
	}

	resetGoalPersistenceTracking() {
		this.goalStatePersistence = undefined;
	}

	clearPersistedGoal(cwd: string, clearedGoal?: ActiveGoal, reason = "goal cleared") {
		dispatch.clearPersistedGoalOn(this, cwd, clearedGoal, reason);
	}

	clearActiveGoal(ctx: StatusContext, reason = "goal cleared", releaseWorkflow = true) {
		dispatch.clearActiveGoalStateOn(this, ctx, reason, releaseWorkflow);
		this.ensureInactiveGoalContextContract(ctx);
	}

	clearCompletedGoal(ctx: StatusContext) {
		dispatch.clearActiveGoalStateOn(this, ctx, "goal cleared", true);
	}

	snapshotSettingsApplicationState(): GoalSettingsRuntimeSnapshot {
		return dispatch.snapshotSettingsApplicationStateOn(this);
	}

	restoreSettingsApplicationState(snapshot: GoalSettingsRuntimeSnapshot) {
		dispatch.restoreSettingsApplicationStateOn(this, snapshot);
	}

	pauseGoalForUnavailableTools(ctx: StatusContext, abortTurn = true, recordUsage = true) {
		return safety.pauseGoalForUnavailableToolsOn(this, ctx, abortTurn, recordUsage);
	}

	showCompletionStatus(ctx: StatusContext) {
		dispatch.showCompletionStatusOn(this, ctx);
	}

	clearCompletionStatusTimer() {
		if (!this.completionStatusTimer) return;
		clearTimeout(this.completionStatusTimer);
		this.completionStatusTimer = undefined;
	}
}
