/**
 * Shared wall-clock time-budget formatting, child startup prompt guidance,
 * and one-shot 80% soft wrap-up warning scheduling.
 */

export const MIN_TIME_BUDGET_SOFT_WARNING_MS = 60_000;
export const TIME_BUDGET_SOFT_WARNING_FRACTION = 0.8;

const ACTIVE_RUN_STATES = new Set(["queued", "running"]);

export interface TimeLimitDisplayInput {
	timeoutMs?: number;
	deadlineAt?: number;
	state?: string;
	now?: number;
}

export interface TimeBudgetSoftWarningSchedule {
	readonly delayMs: number;
	readonly elapsedAtFireMs: number;
	readonly remainingAtFireMs: number;
	readonly timeoutMs: number;
}

export interface TimeBudgetSoftWarningDetails {
	readonly message: string;
	readonly elapsedMs: number;
	readonly remainingMs: number;
	readonly timeoutMs: number;
}

export function formatTimeBudgetDuration(ms: number): string {
	const safeMs = Math.max(0, Math.floor(ms));
	if (safeMs < 1000) return `${safeMs}ms`;
	if (safeMs < 60_000) {
		return safeMs % 1000 === 0 ? `${safeMs / 1000}s` : `${(safeMs / 1000).toFixed(1)}s`;
	}
	const mins = Math.floor(safeMs / 60_000);
	const secs = Math.floor((safeMs % 60_000) / 1000);
	return secs === 0 ? `${mins}m` : `${mins}m${secs}s`;
}

function isPositiveFinite(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isActiveForCountdown(state: string | undefined): boolean {
	return state === undefined || ACTIVE_RUN_STATES.has(state);
}

/**
 * Compact parent-facing fact for run lists and wait timeout progress lines:
 * e.g. `timeout 30m (10m remaining)` while active, `timeout 30m` once terminal.
 */
export function formatTimeLimitFact(input: TimeLimitDisplayInput): string | undefined {
	const hasTimeout = isPositiveFinite(input.timeoutMs);
	const hasDeadline = isPositiveFinite(input.deadlineAt);
	if (!hasTimeout && !hasDeadline) return undefined;
	const showRemaining = hasDeadline && isActiveForCountdown(input.state);
	const remainingText = showRemaining
		? `${formatTimeBudgetDuration(Math.max(0, input.deadlineAt! - (input.now ?? Date.now())))} remaining`
		: undefined;
	if (hasTimeout && remainingText) return `timeout ${formatTimeBudgetDuration(input.timeoutMs!)} (${remainingText})`;
	if (hasTimeout) return `timeout ${formatTimeBudgetDuration(input.timeoutMs!)}`;
	return remainingText;
}

/**
 * Single-line parent-facing status field for exact run inspection (`run-status.ts`):
 * e.g. `Time limit: 30m (10m remaining)` while active, `Time limit: 30m` once terminal.
 */
export function formatRunTimeLimitLine(input: TimeLimitDisplayInput): string | undefined {
	const hasTimeout = isPositiveFinite(input.timeoutMs);
	const hasDeadline = isPositiveFinite(input.deadlineAt);
	if (!hasTimeout && !hasDeadline) return undefined;
	const showRemaining = hasDeadline && isActiveForCountdown(input.state);
	const remainingText = showRemaining
		? `${formatTimeBudgetDuration(Math.max(0, input.deadlineAt! - (input.now ?? Date.now())))} remaining`
		: undefined;
	if (hasTimeout && remainingText) return `Time limit: ${formatTimeBudgetDuration(input.timeoutMs!)} (${remainingText})`;
	if (hasTimeout) return `Time limit: ${formatTimeBudgetDuration(input.timeoutMs!)}`;
	return remainingText ? `Time limit: ${remainingText}` : undefined;
}

export function formatTimeBudgetPromptLine(timeoutMs: number | undefined): string | undefined {
	if (!isPositiveFinite(timeoutMs)) return undefined;
	return `Time budget: ${formatTimeBudgetDuration(timeoutMs)} wall-clock timeout; wrap up with partial findings before timeout.`;
}

export function appendTimeBudgetSystemPrompt(systemPrompt: string, timeoutMs: number | undefined): string {
	const line = formatTimeBudgetPromptLine(timeoutMs);
	if (!line) return systemPrompt;
	return systemPrompt.trim() ? `${systemPrompt.trim()}\n\n${line}` : line;
}

export function computeTimeBudgetSoftWarning(input: {
	timeoutMs?: number;
	deadlineAt?: number;
	now?: number;
}): TimeBudgetSoftWarningSchedule | undefined {
	const { timeoutMs, deadlineAt } = input;
	if (!isPositiveFinite(timeoutMs) || timeoutMs < MIN_TIME_BUDGET_SOFT_WARNING_MS) return undefined;
	const now = input.now ?? Date.now();
	const effectiveDeadline = isPositiveFinite(deadlineAt) ? deadlineAt : now + timeoutMs;
	const remainingNowMs = effectiveDeadline - now;
	if (remainingNowMs <= 0) return undefined;
	const warningRemainingMs = Math.round(timeoutMs * (1 - TIME_BUDGET_SOFT_WARNING_FRACTION));
	const warningAt = effectiveDeadline - warningRemainingMs;
	const delayMs = warningAt - now;
	if (delayMs <= 0) return undefined;
	const elapsedAtFireMs = Math.max(0, timeoutMs - warningRemainingMs);
	return {
		delayMs,
		elapsedAtFireMs,
		remainingAtFireMs: warningRemainingMs,
		timeoutMs,
	};
}

export function formatTimeBudgetSoftWarningMessage(input: {
	elapsedMs: number;
	timeoutMs: number;
	remainingMs: number;
}): string {
	return `Time budget warning: ${formatTimeBudgetDuration(input.elapsedMs)} of ${formatTimeBudgetDuration(input.timeoutMs)} wall-clock limit elapsed (${formatTimeBudgetDuration(input.remainingMs)} remaining). Stop starting new work and wrap up cleanly with your current findings before timeout.`;
}

export function scheduleTimeBudgetSoftWarning(
	input: {
		timeoutMs?: number;
		deadlineAt?: number;
		now?: number;
		setTimeoutFn?: (callback: () => void, ms: number) => NodeJS.Timeout;
		clearTimeoutFn?: (timer: NodeJS.Timeout) => void;
	},
	onWarning: (details: TimeBudgetSoftWarningDetails) => void,
): (() => void) | undefined {
	const schedule = computeTimeBudgetSoftWarning(input);
	if (!schedule) return undefined;
	const setTimer = input.setTimeoutFn ?? setTimeout;
	const clearTimer = input.clearTimeoutFn ?? clearTimeout;
	let cancelled = false;
	const timer = setTimer(() => {
		if (cancelled) return;
		cancelled = true;
		onWarning({
			message: formatTimeBudgetSoftWarningMessage({
				elapsedMs: schedule.elapsedAtFireMs,
				timeoutMs: schedule.timeoutMs,
				remainingMs: schedule.remainingAtFireMs,
			}),
			elapsedMs: schedule.elapsedAtFireMs,
			remainingMs: schedule.remainingAtFireMs,
			timeoutMs: schedule.timeoutMs,
		});
	}, schedule.delayMs);
	timer.unref?.();
	return () => {
		if (cancelled) return;
		cancelled = true;
		clearTimer(timer);
	};
}
