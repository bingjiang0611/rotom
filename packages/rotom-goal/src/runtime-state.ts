import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	checkpointGoalActiveTime,
	formatDuration,
	formatTokenCount,
	goalBudgetTokens,
} from "./accounting.js";
import { formatError, notifyTerminal, safeGoalMenuText } from "./errors.js";
import {
	type ActiveGoal,
	GOAL_STOP_REASONS,
	type GoalRecoveryKind,
	type GoalStopReason,
	type LegacyQueueState,
	type SafetyPauseCause,
} from "./persistence.js";
import type { GoalStatus } from "./prompts.js";
import { REVIEW_LIMITS } from "./reviewer.js";
import { DEFAULT_GOAL_SETTINGS, type GoalSettings } from "./settings.js";

export interface ContinuationTicket {
	goalId: string;
	iteration: number;
	marker: string;
	prompt: string;
}

export interface BudgetWrapUp {
	goalId: string;
	delivered: boolean;
}

export type GoalRunOrigin = "manual" | "automatic";

export interface GoalRecovery {
	goalId: string;
	kind: GoalRecoveryKind;
	automaticOwner: boolean;
	errorMessage?: string;
}

export interface CompletedGoalRun {
	goalId?: string | null;
	origin?: GoalRunOrigin;
	toolAttempted: boolean;
	nextAction?: string;
}

export type StoppedGoalStatus = "paused" | "blocked" | "usage_limited" | "budget_limited";

export type GoalStopRequest =
	| { kind: "explicit_pause"; expectedGoalId: string }
	| { kind: "budget_limit"; expectedGoalId: string; reason: string }
	| {
			kind: "safety_pause";
			expectedGoalId: string;
			cause: SafetyPauseCause;
			abortTurn: boolean;
			reason: string;
	  }
	| { kind: "retry_exhausted"; expectedGoalId: string; reason: string }
	| {
			kind: "tools_unavailable";
			expectedGoalId: string;
			abortTurn: boolean;
			recordUsage: boolean;
	  }
	| { kind: "blocker_report"; expectedGoalId: string; reason: string }
	| {
			kind: "agent_interruption";
			cause?: GoalStopReason;
			expectedGoalId: string;
			status: "paused" | "blocked" | "usage_limited";
			reason: string;
	  }
	| {
			kind: "activation_rollback";
			expectedGoalId: string;
			restoreGoal: ActiveGoal;
			abortTurn: boolean;
	  };

export interface StatusContext {
	cwd: string;
	mode?: "tui" | "rpc" | "json" | "print";
	ui: {
		confirm: (title: string, message: string) => Promise<boolean>;
		notify: (message: string, level?: "info" | "warning" | "error") => void;
		setStatus: (key: string, value: string | undefined) => void;
	};
	isIdle?: () => boolean;
	hasPendingMessages?: () => boolean;
	abort?: () => void;
	sessionManager?: unknown;
}

export const STATUS_KEY = "goal";
export const GOAL_STATE_ENTRY_TYPE = "goal-state";
export const MAX_GOAL_ID_LENGTH = 128;
export const BUDGET_WRAP_UP_MESSAGE_TYPE = "goal-budget-wrap-up";
export const BUDGET_WRAP_UP_PROMPT =
	"The active /goal token budget is exhausted. Stop substantive work and do not call substantive tools. Summarize progress, verified results, remaining work, and blockers concisely. Treat completion as unproven. Do not call goal_complete unless authoritative, requirement-by-requirement evidence already proves every requirement is complete. Weak, indirect, or missing evidence is not enough. Budget exhaustion is not completion.";
export const EMPTY_RESPONSE_LIMIT = 3;
export const PROVIDER_RECOVERY_WAIT_DELAYS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export const NO_PROGRESS_GUIDANCE =
	"The last automatic runs repeated the same observable operation. Change approach or inspect the authoritative current state before acting again; do not repeat an unchanged attempt merely to keep the goal moving.";

const CONTRADICTORY_COMPLETION_PATTERNS = [
	/(?<!could\s)\bnot\s+(?:yet\s+)?(?:complete|completed|done|finished)\b/i,
	/\bstill\s+(?:incomplete|failing|failing\s+tests?|fails?)\b/i,
	/\btests?\s+(?:still\s+)?fail(?:ing)?\b/i,
] as const;

/** Canonical Goal state passed to the in-process managed-run publisher. */
export type GoalStateSnapshotStatus = GoalStatus | "cleared";

export interface GoalStateSnapshot {
	goalId: string;
	status: GoalStateSnapshotStatus;
	activity?: "running" | "recovering" | "waiting";
	recovery?: GoalRecoveryKind;
	resumeAt?: number;
	stopReason?: GoalStopReason;
	summary?: string;
	reason?: string;
}

export interface GoalTerminalDetails {
	goalId: string;
	summary?: string;
	reason?: string;
}

export interface GoalSettingsRuntimeSnapshot {
	settings: GoalSettings;
	activeGoal?: ActiveGoal;
	legacyQueueState?: LegacyQueueState;
	legacyExperimentalGoalsSetting: boolean;
	continuationIntent?: ContinuationTicket;
	continuationDelivery?: ContinuationTicket;
	goalRecovery?: GoalRecovery;
	budgetWrapUp?: BudgetWrapUp;
	guardAbortGoalId?: string;
	staleGoalToolCallsBlocked: boolean;
	cancelledContinuationMarkers: Array<[string, string]>;
	terminalDetails?: GoalTerminalDetails;
}

/** Terminal statuses for Goal persistence and managed-run lifecycle publication. */
export function isTerminalGoalStatus(status: GoalStateSnapshotStatus): boolean {
	return status !== "active" && status !== "queued";
}

export function buildGoalStateSnapshot(
	goal: ActiveGoal,
	summary: string | undefined,
	reason: string | undefined,
): GoalStateSnapshot {
	const snapshot: GoalStateSnapshot = { goalId: goal.id, status: goal.status };
	if (goal.stopReason) snapshot.stopReason = goal.stopReason;
	if (goal.status === "active") {
		snapshot.activity = goal.waiting ? "waiting" : goal.recovery ? "recovering" : "running";
		if (goal.recovery) snapshot.recovery = goal.recovery;
		if (goal.waiting) {
			snapshot.reason = goal.waiting.reason;
			if (goal.waiting.resumeAt !== undefined) snapshot.resumeAt = goal.waiting.resumeAt;
		}
	}
	if (goal.status === "complete" && summary) snapshot.summary = summary;
	else if (isTerminalGoalStatus(goal.status)) {
		snapshot.reason = reason ?? (goal.stopReason ? GOAL_STOP_REASONS[goal.stopReason] : undefined);
	}
	return snapshot;
}

export function createGoal(
	text: string,
	tokenBudget: number | undefined,
	baselineTokens: number,
): ActiveGoal {
	const now = Date.now();
	return {
		id: randomUUID(),
		text,
		status: "active",
		startedAt: now,
		updatedAt: now,
		iteration: 0,
		tokenBudget,
		tokensUsed: 0,
		timeUsedSeconds: 0,
		baselineTokens,
		usageAccountingVersion: 2,
		activeStartedAt: now,
		automaticModelTurns: 0,
		toolFreeRepeatCount: 0,
		emptyResponseCount: 0,
	};
}

export function transitionGoal(goal: ActiveGoal, requestedStatus: GoalStatus): ActiveGoal {
	const now = Date.now();
	const status =
		requestedStatus === "active" &&
		goal.tokenBudget !== undefined &&
		goalBudgetTokens(goal) >= goal.tokenBudget
			? "budget_limited"
			: requestedStatus;
	const next = {
		...goal,
		status,
		updatedAt: now,
		stopReason: status === "active" ? undefined : goal.stopReason,
		recovery: undefined,
		...(status === "active" ? {} : { waiting: undefined }),
	};
	checkpointGoalActiveTime(next, now, status === "active" && !next.waiting);
	return next;
}

export function nextGoalInstance(goal: ActiveGoal): ActiveGoal {
	return { ...goal, id: randomUUID(), updatedAt: Date.now() };
}

export function editedGoalStatus(status: GoalStatus): GoalStatus {
	if (status === "paused" || status === "blocked" || status === "usage_limited") return status;
	return "active";
}

export function incrementGoal(goal: ActiveGoal): ActiveGoal {
	return { ...goal, iteration: goal.iteration + 1, updatedAt: Date.now() };
}

export function formatStatus(
	goal: ActiveGoal | undefined,
	automaticTurnLimit: number | null = DEFAULT_GOAL_SETTINGS.continuationLimits.automaticTurns,
) {
	if (!goal) return undefined;
	if (goal.status === "complete") return "complete";
	const automatic =
		automaticTurnLimit === null
			? "automatic Unlimited"
			: `automatic ${goal.automaticModelTurns}/${automaticTurnLimit} · ${Math.max(0, automaticTurnLimit - goal.automaticModelTurns)} left`;
	if (goal.status === "queued") return `queued · ${automatic}`;
	if (goal.recovery) return `recovering (${goal.recovery}) · host retry/compaction · ${automatic}`;
	if (goal.waiting) {
		return `waiting ${safeGoalMenuText(goal.waiting.reason)} · ${automatic}`;
	}
	if (goal.status === "paused" && goal.safetyPauseCause === "continuation_limit") {
		if (automaticTurnLimit === null) {
			return `paused · previous automatic limit at ${goal.automaticModelTurns}`;
		}
		if (goal.automaticModelTurns < automaticTurnLimit) {
			return `paused · automatic ${goal.automaticModelTurns}/${automaticTurnLimit}`;
		}
		return `paused · automatic limit ${goal.automaticModelTurns}/${automaticTurnLimit}`;
	}
	if (goal.status === "paused" && goal.safetyPauseCause === "checkpoint") {
		return `paused · soft checkpoint · ${automatic}`;
	}
	if (goal.status === "paused")
		return `paused${goal.stopReason ? ` · ${GOAL_STOP_REASONS[goal.stopReason]}` : ""} · ${automatic}`;
	if (goal.status === "blocked") return `blocked · ${automatic}`;
	if (goal.status === "usage_limited") return `usage · ${automatic}`;
	if (goal.status === "budget_limited") return `budget ${formatBudget(goal)} · ${automatic}`;
	if (goal.tokenBudget !== undefined) return `active ${formatBudget(goal)} · ${automatic}`;
	return `active ${formatDuration(goal.timeUsedSeconds)} · ${automatic}`;
}

export function formatBudget(goal: ActiveGoal) {
	return `${formatTokenCount(goalBudgetTokens(goal))}/${formatTokenCount(goal.tokenBudget ?? 0)}`;
}

export function goalSummary(
	goal: ActiveGoal,
	automaticTurnLimit: number | null = DEFAULT_GOAL_SETTINGS.continuationLimits.automaticTurns,
) {
	const summary = [
		`Goal: ${goal.text}`,
		`Status: ${goal.waiting ? "waiting" : goal.recovery ? "recovering" : goal.status}`,
		...(goal.recovery
			? [`Recovery: ${goal.recovery} (owned by Pi; Goal does not schedule retries)`]
			: []),
		...(goal.stopReason
			? [`Stop reason: ${goal.stopReason} · ${GOAL_STOP_REASONS[goal.stopReason]}`]
			: []),
		...(goal.waiting
			? [
					`Waiting: ${safeGoalMenuText(goal.waiting.reason, 1_000)}`,
					...(goal.waiting.resumeAt === undefined
						? []
						: [`Resume deadline: ${new Date(goal.waiting.resumeAt).toISOString()}`]),
				]
			: []),
		`Iteration: ${goal.iteration}`,
		automaticTurnLimit === null
			? `Automatic work: ${goal.automaticModelTurns} responses · Unlimited`
			: `Automatic work: ${goal.automaticModelTurns} of ${automaticTurnLimit} responses`,
		...(goal.lastContinuationAction
			? [
					`Last recorded next step (plan, not progress): ${safeGoalMenuText(goal.lastContinuationAction, 1_000)}`,
				]
			: []),
		`Active elapsed: ${formatDuration(goal.timeUsedSeconds)}`,
		`Tokens: ${goal.tokenBudget === undefined ? formatTokenCount(goalBudgetTokens(goal)) : formatBudget(goal)}`,
		...(goal.review
			? [
					`Completion review: ${goal.review.status} · ${goal.review.attempts}/${REVIEW_LIMITS.attempts} attempts · ${formatTokenCount(goal.review.reportedTokens)} reported tokens (partial; USD/credits unknown)`,
				]
			: []),
	];
	if (goal.safetyPauseCause) {
		if (goal.safetyPauseCause === "continuation_limit") {
			summary.push(
				`Safety pause: automatic-work limit reached (${goal.automaticModelTurns} of ${automaticTurnLimit ?? "Unlimited"} responses). Progress is saved; open /goal to review and continue.`,
			);
		} else if (goal.safetyPauseCause === "checkpoint") {
			const windowTokens = Math.max(
				0,
				goalBudgetTokens(goal) - (goal.checkpointTokenBaseline ?? 0),
			);
			summary.push(
				`Soft checkpoint pause: ${goal.checkpointWindowTurns ?? 0} automatic responses and ${formatTokenCount(windowTokens)} tokens in this window. Progress is saved; /goal resume continues with a fresh window, /goal edit <objective> adjusts, and /goal pause or /goal clear stops.`,
			);
		} else {
			summary.push(
				"Safety pause: no progress. Progress is saved; open /goal to review and continue.",
			);
		}
	}
	summary.push(`Commands: ${goalCommandHint(goal)}`);
	return summary.join("\n");
}

export function hasPendingMessages(ctx: StatusContext) {
	return ctx.hasPendingMessages?.() ?? false;
}

export function abortCurrentTurn(ctx: StatusContext) {
	try {
		ctx.abort?.();
	} catch {
		// Best effort: stale goal guards still prevent follow-on tool calls.
	}
}

export function blocksStaleGoalToolCalls(status: GoalStatus) {
	return (
		status === "paused" ||
		status === "blocked" ||
		status === "usage_limited" ||
		status === "budget_limited"
	);
}

export function isResumableGoalStatus(status: GoalStatus) {
	return blocksStaleGoalToolCalls(status);
}

export function stoppedStatusLabel(status: GoalStatus) {
	if (status === "usage_limited") return "usage-limited";
	if (status === "budget_limited") return "budget-limited";
	return status;
}

export function isContradictoryCompletionSummary(summary: string) {
	return CONTRADICTORY_COMPLETION_PATTERNS.some((pattern) => pattern.test(summary));
}

export function goalIdRejectionReason(goal: ActiveGoal, requestedGoalId: string) {
	if (!requestedGoalId) return "missing goal_id";
	if (requestedGoalId.length > MAX_GOAL_ID_LENGTH) return "goal_id is too long";
	if (requestedGoalId !== goal.id) return "goal_id does not match the active goal";
	return undefined;
}

export function goalContractEntries(ctx: StatusContext) {
	const sessionManager = ctx.sessionManager as
		| {
				buildContextEntries?: () => unknown[];
				buildSessionContext?: () => { messages?: unknown[] };
				getBranch?: () => unknown[];
				getEntries?: () => unknown[];
		  }
		| undefined;
	const historyEntries = sessionManager?.getBranch?.() ?? sessionManager?.getEntries?.() ?? [];
	return {
		contextEntries:
			sessionManager?.buildSessionContext?.().messages ??
			sessionManager?.buildContextEntries?.() ??
			historyEntries,
		historyEntries,
	};
}

export async function sendPrompt(
	pi: ExtensionAPI,
	ctx: StatusContext,
	prompt: string,
	isCurrent?: () => boolean,
) {
	try {
		await pi.sendUserMessage(prompt, { deliverAs: "followUp" });
		return true;
	} catch (error) {
		if (!isCurrent || isCurrent()) {
			notifyTerminal(ctx.ui, `Goal prompt failed: ${formatError(error)}`, "error");
		}
		return false;
	}
}

export function continuationMarker(goal: ActiveGoal) {
	return `${goal.id}:${goal.iteration}:${randomUUID()}`;
}

function goalCommandHint(goal: ActiveGoal, experimentalGoals = false) {
	const queueCommands = experimentalGoals
		? ", /goal add <objective>, /goal prioritize <objective>, /goal drop-last, /goal skip"
		: "";
	if (goal.waiting) {
		return `/goal resume, /goal edit <objective>, /goal pause, /goal clear${queueCommands}`;
	}
	if (goal.status === "active") {
		return `/goal resume (only when idle), /goal edit <objective>, /goal pause, /goal clear${queueCommands}`;
	}
	if (isResumableGoalStatus(goal.status)) {
		return `/goal edit <objective>, /goal resume, /goal clear${queueCommands}`;
	}
	return `/goal edit <objective>, /goal clear${queueCommands}`;
}
