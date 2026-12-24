import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	isNonNegativeFiniteNumber,
	nonNegativeFiniteNumber,
	normalizeTokenBudget,
} from "./accounting.js";
import type { GoalStatus } from "./prompts.js";
import { type GoalWait, normalizeGoalWait } from "./wait.js";
import { normalizeReview, type ReviewRecord } from "./reviewer.js";

const GOAL_STATE_ENTRY_TYPE = "goal-state";
const LEGACY_GOALS_STATE_ENTRY_TYPE = "goals-state";
const STATE_FILE = join(getAgentDir(), "pi-goal-state.json");

export type SafetyPauseCause = "continuation_limit" | "no_progress" | "checkpoint";

/** Stable metadata only: never authorization to replay a request or tool. */
export const GOAL_STOP_REASONS = {
	explicit_pause: "Paused by user",
	budget_limit: "Token budget reached",
	safety_pause: "Automatic-work safety limit reached",
	retry_exhausted: "Context recovery failed; inspect the error before resuming",
	provider_retry_exhausted: "Provider recovery remained exhausted after three scheduled waits; check the connection and use /goal resume",
	tools_unavailable: "Required Goal tools unavailable",
	blocker_report: "External blocker reported",
	agent_interruption: "Model run interrupted",
	activation_rollback: "Goal activation failed",
	missing_decision: "No continuation decision; review the last response before resuming",
	empty_responses: "Three automatic continuations completed without performing any operation",
	review_exhausted: "Automatic completion-review allowance exhausted; manual acceptance is required",
	session_restored: "Session restored; use /goal resume to continue without replaying old work",
	checkpoint: "Soft checkpoint reached; review progress before continuing",
	provider_terminal: "Provider authentication or circuit-breaker failure; inspect the provider before resuming",
} as const;
export type GoalStopReason = keyof typeof GOAL_STOP_REASONS;
export type GoalRecoveryKind = "provider_retry" | "compaction_retry";

export interface ActiveGoal {
	id: string;
	text: string;
	status: GoalStatus;
	startedAt: number;
	updatedAt: number;
	iteration: number;
	tokenBudget?: number;
	tokensUsed: number;
	timeUsedSeconds: number;
	baselineTokens: number;
	usageAccountingVersion?: 2;
	activeStartedAt?: number;
	automaticModelTurns: number;
	toolFreeRepeatCount: number;
	lastToolFreeOutputFingerprint?: string;
	/** Consecutive automatic runs without a non-control tool call. */
	emptyResponseCount?: number;
	/** The current automatic epoch already received its no-progress nudge. */
	noProgressWarningIssued?: boolean;
	/** Display-only last accepted plan; never proof of progress or replay authority. */
	lastContinuationAction?: string;
	safetyPauseCause?: SafetyPauseCause;
	stopReason?: GoalStopReason;
	/** Display-only host recovery state; discarded on session restoration. */
	recovery?: GoalRecoveryKind;
	/** Consecutive exhausted provider-recovery waits already scheduled, maximum three. */
	providerRecoveryWaitAttempts?: number;
	safetyResetPending?: boolean;
	waiting?: GoalWait;
	/** Review attempts survive resume/edit; an interrupted request is not replayable. */
	review?: ReviewRecord;
	/** Automatic turns counted in the current soft-checkpoint window. */
	checkpointWindowTurns?: number;
	/** Cumulative token usage when the current soft-checkpoint window started. */
	checkpointTokenBaseline?: number;
}

export interface GoalStateEntryData {
	goal: ActiveGoal | null;
}

export interface LegacyQueueState {
	reason: "canonical-queue" | "legacy-goals";
	retainedGoals: number;
}

export interface LoadedGoalState {
	goal: ActiveGoal | undefined;
	legacyQueueState: LegacyQueueState | undefined;
	source: "none" | "canonical" | "legacy-goals";
}

interface SessionEntry {
	type?: string;
	customType?: string;
	data?: unknown;
}

interface SessionContext {
	sessionManager?: {
		getBranch?: () => SessionEntry[];
		getEntries?: () => SessionEntry[];
	};
}

export function serializeGoalState(goal: ActiveGoal | undefined): GoalStateEntryData {
	return { goal: goal ?? null };
}

export function loadGoalStateFromSession(ctx: SessionContext): LoadedGoalState {
	const entries = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
	const canonicalEntry = entries
		.filter((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_ENTRY_TYPE)
		.pop();
	if (canonicalEntry) return loadCanonicalGoalState(canonicalEntry.data);

	const legacyEntry = entries
		.filter(
			(entry) => entry.type === "custom" && entry.customType === LEGACY_GOALS_STATE_ENTRY_TYPE,
		)
		.pop();
	return legacyEntry ? loadLegacyGoalsState(legacyEntry.data) : emptyGoalState("none");
}

function loadCanonicalGoalState(data: unknown): LoadedGoalState {
	if (!isRecord(data)) return emptyGoalState("canonical");
	const rawGoal = data.goal;
	if (rawGoal !== null && !isGoal(rawGoal)) return emptyGoalState("canonical");
	const rawQueue = Object.hasOwn(data, "queue") ? data.queue : undefined;
	if (rawQueue !== undefined && (!Array.isArray(rawQueue) || !rawQueue.every(isQueueGoal))) {
		return emptyGoalState("canonical");
	}
	const pendingAction = Object.hasOwn(data, "pendingAction")
		? normalizeCanonicalPendingAction(data.pendingAction)
		: undefined;
	if (Object.hasOwn(data, "pendingAction") && !pendingAction) return emptyGoalState("canonical");
	const hasQueueFields = rawQueue !== undefined || pendingAction !== undefined;
	if (hasQueueFields || (isGoal(rawGoal) && rawGoal.status === "queued")) {
		return legacyQueueState("canonical", {
			reason: "canonical-queue",
			retainedGoals: countCanonicalLegacyGoals(rawGoal, rawQueue, pendingAction),
		});
	}

	let goal = rawGoal === null ? undefined : normalizeLoadedGoal(rawGoal);
	if (goal?.status === "complete") goal = undefined;
	return { goal, legacyQueueState: undefined, source: "canonical" };
}

function countCanonicalLegacyGoals(
	goal: unknown,
	queue: ActiveGoal[] | undefined,
	pendingAction: { kind: string } | undefined,
) {
	let count = isGoal(goal) && goal.status !== "complete" ? 1 : 0;
	count += (queue ?? []).filter((queuedGoal) => queuedGoal.status !== "complete").length;
	if (pendingAction?.kind === "prioritize") count += 1;
	return count;
}

function normalizeCanonicalPendingAction(value: unknown): { kind: string } | undefined {
	if (!isRecord(value)) return undefined;
	if (value.kind === "prioritize" && validObjective(value.objective)) return { kind: "prioritize" };
	if (
		value.kind === "advance" &&
		typeof value.goalId === "string" &&
		value.goalId.trim() &&
		(value.reason === "complete" || value.reason === "skip") &&
		validObjective(value.completedText)
	) {
		return { kind: "advance" };
	}
	return undefined;
}

function loadLegacyGoalsState(data: unknown): LoadedGoalState {
	if (!isRecord(data)) return emptyGoalState("legacy-goals");
	let rawGoals: ActiveGoal[];
	if (Array.isArray(data.goals)) {
		if (!data.goals.every(isGoal)) return emptyGoalState("legacy-goals");
		rawGoals = data.goals.filter((goal) => goal.status !== "complete");
	} else if (isGoal(data.goal) && data.goal.status !== "complete") {
		rawGoals = [data.goal];
	} else {
		rawGoals = [];
	}
	const pendingAction = normalizeLegacyPendingPrioritize(data.pendingUnshift);
	if (rawGoals.length === 1 && rawGoals[0]?.status !== "queued" && pendingAction === undefined) {
		return {
			goal: normalizeLoadedGoal(rawGoals[0]),
			legacyQueueState: undefined,
			source: "legacy-goals",
		};
	}
	if (rawGoals.length === 0 && pendingAction === undefined) return emptyGoalState("legacy-goals");
	return legacyQueueState("legacy-goals", {
		reason: "legacy-goals",
		retainedGoals: rawGoals.length + (pendingAction ? 1 : 0),
	});
}

function normalizeLegacyPendingPrioritize(value: unknown): { objective: string } | undefined {
	if (!isRecord(value) || !validObjective(value.objective)) return undefined;
	return { objective: value.objective };
}

function validObjective(value: unknown): value is string {
	return typeof value === "string" && Boolean(value.trim()) && value.length <= 4_000;
}

export function normalizeLoadedGoal(goal: ActiveGoal): ActiveGoal {
	const now = Date.now();
	const review = normalizeReview(goal.review);
	const status = goal.status === "active" && review?.status === "running" ? "paused" : goal.status;
	const waiting = status === "active" ? normalizeGoalWait(goal.waiting) : undefined;
	return {
		...goal,
		status,
		startedAt: isNonNegativeFiniteNumber(goal.startedAt) ? goal.startedAt : now,
		updatedAt: isNonNegativeFiniteNumber(goal.updatedAt) ? goal.updatedAt : now,
		iteration: Math.max(0, Math.floor(nonNegativeFiniteNumber(goal.iteration))),
		tokenBudget: normalizeTokenBudget(goal.tokenBudget),
		tokensUsed: nonNegativeFiniteNumber(goal.tokensUsed),
		timeUsedSeconds: nonNegativeFiniteNumber(goal.timeUsedSeconds),
		baselineTokens: nonNegativeFiniteNumber(goal.baselineTokens),
		activeStartedAt: status === "active" && !waiting ? now : undefined,
		automaticModelTurns: normalizeSafetyCounter(goal.automaticModelTurns),
		toolFreeRepeatCount: normalizeSafetyCounter(goal.toolFreeRepeatCount),
		lastToolFreeOutputFingerprint: normalizeOutputFingerprint(goal.lastToolFreeOutputFingerprint),
		emptyResponseCount: normalizeSafetyCounter(goal.emptyResponseCount),
		noProgressWarningIssued: goal.noProgressWarningIssued === true ? true : undefined,
		lastContinuationAction: typeof goal.lastContinuationAction === "string" && goal.lastContinuationAction.trim() && goal.lastContinuationAction.length <= 2_000 ? goal.lastContinuationAction : undefined,
		safetyPauseCause: normalizeSafetyPauseCause(goal.safetyPauseCause),
		stopReason: typeof goal.stopReason === "string" && Object.hasOwn(GOAL_STOP_REASONS, goal.stopReason) ? goal.stopReason : undefined,
		recovery: undefined,
		providerRecoveryWaitAttempts: normalizeSafetyCounter(goal.providerRecoveryWaitAttempts),
		safetyResetPending: goal.safetyResetPending === true ? true : undefined,
		waiting,
		review,
		checkpointWindowTurns: normalizeSafetyCounter(goal.checkpointWindowTurns),
		checkpointTokenBaseline: nonNegativeFiniteNumber(goal.checkpointTokenBaseline),
	};
}

function normalizeSafetyCounter(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function normalizeOutputFingerprint(value: unknown) {
	return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;
}

function normalizeSafetyPauseCause(value: unknown): SafetyPauseCause | undefined {
	return value === "continuation_limit" || value === "no_progress" || value === "checkpoint"
		? value
		: undefined;
}

export const GOAL_STATE_CHECKPOINT_INTERVAL_TURNS = 10;
export const GOAL_STATE_CHECKPOINT_INTERVAL_MS = 60_000;

export interface GoalStatePersistenceCursor {
	goalId: string;
	structuralSignature: string;
	counterSignature: string;
	persistedAt: number;
	iteration: number;
	automaticModelTurns: number;
	checkpointWindowTurns: number;
}

/** State changes that must be written immediately for accurate resume/review. */
export function goalStructuralSignature(goal: ActiveGoal): string {
	return JSON.stringify({
		id: goal.id,
		text: goal.text,
		status: goal.status,
		startedAt: goal.startedAt,
		tokenBudget: goal.tokenBudget,
		baselineTokens: goal.baselineTokens,
		usageAccountingVersion: goal.usageAccountingVersion,
		safetyPauseCause: goal.safetyPauseCause,
		stopReason: goal.stopReason,
		waiting: goal.waiting,
		review: goal.review,
		recovery: goal.recovery,
		lastContinuationAction: goal.lastContinuationAction,
		safetyResetPending: goal.safetyResetPending,
		noProgressWarningIssued: goal.noProgressWarningIssued,
		emptyResponseCount: goal.emptyResponseCount,
		toolFreeRepeatCount: goal.toolFreeRepeatCount,
		lastToolFreeOutputFingerprint: goal.lastToolFreeOutputFingerprint,
		providerRecoveryWaitAttempts: goal.providerRecoveryWaitAttempts,
	});
}

/** Volatile counters that only need periodic checkpoint persistence. */
export function goalCounterSignature(goal: ActiveGoal): string {
	return JSON.stringify({
		tokensUsed: goal.tokensUsed,
		timeUsedSeconds: goal.timeUsedSeconds,
		iteration: goal.iteration,
		automaticModelTurns: goal.automaticModelTurns,
		checkpointWindowTurns: goal.checkpointWindowTurns,
		checkpointTokenBaseline: goal.checkpointTokenBaseline,
	});
}

export function createGoalStatePersistenceCursor(
	goal: ActiveGoal,
	now = Date.now(),
): GoalStatePersistenceCursor {
	return {
		goalId: goal.id,
		structuralSignature: goalStructuralSignature(goal),
		counterSignature: goalCounterSignature(goal),
		persistedAt: now,
		iteration: goal.iteration,
		automaticModelTurns: goal.automaticModelTurns,
		checkpointWindowTurns: goal.checkpointWindowTurns ?? 0,
	};
}

export function shouldPersistGoalState(
	goal: ActiveGoal,
	cursor: GoalStatePersistenceCursor | undefined,
	now = Date.now(),
): boolean {
	if (!cursor || cursor.goalId !== goal.id) return true;
	if (goalStructuralSignature(goal) !== cursor.structuralSignature) return true;
	if (goalCounterSignature(goal) === cursor.counterSignature) return false;
	if (now - cursor.persistedAt >= GOAL_STATE_CHECKPOINT_INTERVAL_MS) return true;
	if (goal.iteration - cursor.iteration >= GOAL_STATE_CHECKPOINT_INTERVAL_TURNS) return true;
	if (
		goal.automaticModelTurns - cursor.automaticModelTurns >=
		GOAL_STATE_CHECKPOINT_INTERVAL_TURNS
	) {
		return true;
	}
	return (
		(goal.checkpointWindowTurns ?? 0) - cursor.checkpointWindowTurns >=
		GOAL_STATE_CHECKPOINT_INTERVAL_TURNS
	);
}

export function clearLegacyPersistedGoal(cwd: string) {
	if (!existsSync(STATE_FILE)) return;
	const goals = readState();
	delete goals[cwd];
	mkdirSync(dirname(STATE_FILE), { recursive: true });
	writeFileSync(STATE_FILE, `${JSON.stringify(goals, null, 2)}\n`);
}

function readState(): Record<string, unknown> {
	if (!existsSync(STATE_FILE)) return {};
	try {
		const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function isGoal(value: unknown): value is ActiveGoal {
	if (!isRecord(value)) return false;
	return (
		typeof value.id === "string" &&
		Boolean(value.id) &&
		value.id === value.id.trim() &&
		validObjective(value.text) &&
		[
			"active",
			"queued",
			"paused",
			"blocked",
			"usage_limited",
			"budget_limited",
			"complete",
		].includes(String(value.status)) &&
		typeof value.startedAt === "number" &&
		typeof value.updatedAt === "number" &&
		typeof value.iteration === "number" &&
		typeof value.tokensUsed === "number" &&
		typeof value.timeUsedSeconds === "number" &&
		typeof value.baselineTokens === "number" &&
		(value.activeStartedAt === undefined || typeof value.activeStartedAt === "number") &&
		(value.safetyResetPending === undefined || typeof value.safetyResetPending === "boolean")
	);
}

function isQueueGoal(value: unknown): value is ActiveGoal {
	return isGoal(value) && value.status !== "complete";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyGoalState(source: LoadedGoalState["source"]): LoadedGoalState {
	return {
		goal: undefined,
		legacyQueueState: undefined,
		source,
	};
}

function legacyQueueState(
	source: LoadedGoalState["source"],
	legacyQueue: LegacyQueueState,
): LoadedGoalState {
	return {
		goal: undefined,
		legacyQueueState: legacyQueue,
		source,
	};
}
