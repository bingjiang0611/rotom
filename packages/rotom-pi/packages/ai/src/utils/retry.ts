import type { AssistantMessage } from "../types.ts";
import {
	buildProviderErrorPattern,
	NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN,
	NON_RETRYABLE_TERMINAL_AUTH_ERROR_PATTERN,
	RETRYABLE_PROVIDER_ERROR_PATTERN,
} from "./retry-patterns.ts";

/**
 * Retry policy: bounded attempts with exponential backoff (`baseDelayMs * 2^(attempt-1)`).
 * `maxAgentDelayMs` caps each computed delay and defaults to 60 seconds.
 * Matches `settings.retry` (`enabled`, `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`) in coding-agent; kept
 * here so the policy and the loop that applies it live together and stay reusable by the SDK
 * and other callers. The provider error wording it classifies lives in retry-patterns.ts.
 */
export interface RetryPolicy {
	enabled: boolean;
	/** Max retry attempts (0 = no retries). The initial call never counts as a retry. */
	maxRetries: number;
	/** Base delay in ms. Per-attempt delay is `baseDelayMs * 2^(attempt-1)` before jitter. */
	baseDelayMs: number;
	/** Optional cap for agent-level retry delays in ms. Defaults to 60 seconds. */
	maxAgentDelayMs?: number;
}

export const DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 60_000;

export function retryDelayMs(policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs">, attempt: number): number {
	const delay = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	const safeDelay = Number.isSafeInteger(delay) ? delay : Number.MAX_SAFE_INTEGER;
	return Math.min(safeDelay, policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
}

/** Optional callbacks emitted by {@link retryAssistantCall} around each retry. */
export interface RetryCallbacks {
	/** Emitted before the backoff sleep of each retry attempt (1-indexed). */
	onRetryScheduled?: (
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
	) => void | Promise<void>;
	/** Emitted after the backoff sleep, immediately before the retried call starts. */
	onRetryAttemptStart?: () => void | Promise<void>;
	/** Emitted once when the loop ends: success if a later call completed normally. */
	onRetryFinished?: (success: boolean, attempt: number, finalError?: string) => void | Promise<void>;
}

class RetrySleepAbortError extends Error {
	constructor() {
		super("Aborted");
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new RetrySleepAbortError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new RetrySleepAbortError());
		};
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Run a single assistant-producing call with bounded retry on transient errors.
 *
 * Behavior:
 * - A successful response is returned immediately. Aborts are terminal and never
 *   retried, but reported as unsuccessful if they happen after a retry was scheduled.
 *   Aborts during the backoff sleep are normalized to an aborted `AssistantMessage`
 *   too, so callers do not need to care when cancellation happened.
 * - A non-retryable error (per {@link isRetryableAssistantError}, including quota/
 *   billing exhaustion) is returned immediately so deterministic errors fail fast.
 * - Otherwise retries up to `maxRetries` times with exponential backoff, emitting
 *   `onRetryScheduled` before each sleep, `onRetryAttemptStart` after each sleep before
 *   the retried call starts, and `onRetryFinished` once at the end (whether the loop
 *   ends in success, exhausted retries, or an aborted backoff).
 *
 * When `policy` is undefined or disabled, the first response is returned unchanged
 * (equivalent to calling `produce()` directly).
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	for (;;) {
		const response = await produce();

		// Abort: terminal but not successful. Never retry an aborted message.
		if (response.stopReason === "aborted") {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt);
			return response;
		}

		// Success: non-error, non-abort responses return as-is.
		if (response.stopReason !== "error") {
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return response;
		}

		// Non-retryable, or budget exhausted: return the final error message. An account
		// limit gets actionable advice, because no retry can clear it.
		if (attempt >= maxAttempts || !isRetryableAssistantError(response)) {
			const final = annotateLimitError(response);
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, final.errorMessage);
			return final;
		}

		attempt++;
		lastRetry = { attempt, errorMessage: response.errorMessage || "Unknown error" };
		// A provider that answered with Retry-After decides the wait, capped by the same
		// agent-level maximum as the exponential backoff.
		const requestedDelayMs = serverRequestedDelayMs(response);
		const delayMs =
			requestedDelayMs === undefined
				? retryDelayMs(policy!, attempt)
				: Math.min(requestedDelayMs, policy?.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
		await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage);

		// Normalize aborts during retry backoff to the same AssistantMessage shape as
		// provider stream aborts, so callers do not need to care when cancellation happened.
		try {
			await sleep(delayMs, signal);
		} catch (error) {
			await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
			if (error instanceof RetrySleepAbortError) {
				const { errorMessage: _errorMessage, ...rest } = response;
				return { ...rest, stopReason: "aborted" };
			}
			throw error;
		}
		await callbacks?.onRetryAttemptStart?.();
	}
}

/**
 * Classifies whether a failed assistant message looks like a transient provider
 * or transport error, so callers can decide if the last assistant turn should be
 * restarted.
 *
 * This does not implement retry policy. Callers should first handle context
 * overflow separately, then apply their own retry budget, backoff, and reporting
 * before restarting the assistant turn.
 */
export function isRetryableAssistantError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" || !message.errorMessage) return false;
	const errorMessage = message.errorMessage;
	if (NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorMessage)) return false;
	if (NON_RETRYABLE_TERMINAL_AUTH_ERROR_PATTERN.test(errorMessage)) return false;
	return RETRYABLE_PROVIDER_ERROR_PATTERN.test(errorMessage);
}

/**
 * Whether the failure is an account limit (HTTP 402, balance, quota, billing) that no
 * retry can fix, so the caller can stop at once and tell the user what to do.
 */
export function isNonRetryableLimitAssistantError(message: AssistantMessage): boolean {
	return message.stopReason === "error" && !!message.errorMessage && NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(message.errorMessage);
}

/** Marks the appended advice, so re-annotating a message never repeats it. */
const LIMIT_HINT_MARKER = "[rotom]";

/**
 * Actionable advice for an account limit: which provider stopped the request and what the
 * user can do. Appended to the provider's own text, which stays first and keeps matching.
 */
export function limitErrorHint(provider: string): string {
	const name = provider || "The provider";
	return `${LIMIT_HINT_MARKER} ${name} reported an account limit (balance, quota or billing). Retrying cannot succeed: top up that provider account or switch models.`;
}

/** Appends the limit advice once, leaving non-limit and already-annotated messages untouched. */
export function annotateLimitError(message: AssistantMessage): AssistantMessage {
	if (!isNonRetryableLimitAssistantError(message)) return message;
	const errorMessage = message.errorMessage!;
	if (errorMessage.includes(LIMIT_HINT_MARKER)) return message;
	return { ...message, errorMessage: `${errorMessage}\n${limitErrorHint(message.provider)}` };
}

const RETRY_AFTER_MS_HINT = /retry-after-ms\s*[:=]\s*(\d+(?:\.\d+)?)/i;
const SERVER_REQUESTED_DELAY = /server requested (\d+(?:\.\d+)?)s retry delay/i;
const RETRY_AFTER_HINT = /retry-after\s*[:=]\s*(\d+(?:\.\d+)?)/i;

/**
 * The delay a provider asked for, in milliseconds: the structured field when a provider sets
 * it, otherwise the `retry-after-ms` / `retry-after` value (or the reported seconds from the
 * provider retry cap) that the provider wrote into the error text.
 */
export function serverRequestedDelayMs(message: AssistantMessage): number | undefined {
	if (typeof message.retryAfterMs === "number" && Number.isFinite(message.retryAfterMs) && message.retryAfterMs >= 0) {
		return message.retryAfterMs;
	}
	const errorMessage = message.errorMessage;
	if (!errorMessage) return undefined;
	const ms = RETRY_AFTER_MS_HINT.exec(errorMessage);
	if (ms) return Math.round(Number(ms[1]));
	const requested = SERVER_REQUESTED_DELAY.exec(errorMessage);
	if (requested) return Math.round(Number(requested[1]) * 1000);
	const seconds = RETRY_AFTER_HINT.exec(errorMessage);
	if (seconds) return Math.round(Number(seconds[1]) * 1000);
	return undefined;
}

// Failures that prove the request never reached the provider: DNS, refused or
// unroutable connects, connect timeouts, and proxy tunnel/TLS setup failures
// (providers append these as "(caused by: ...)", see `withConnectFailureCause`).
// Like Codex's connect-only rule, an opaque "fetch failed" or a reset after the
// request was sent is excluded: it may already be processed and billed, so it
// keeps the bounded retry budget, as do mid-stream drops and timeouts.
const CONNECTION_FAILURE_ERROR_PATTERN = buildProviderErrorPattern([
	"getaddrinfo",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"ENETUNREACH",
	"ENETDOWN",
	"EHOSTUNREACH",
	"EADDRNOTAVAIL",
	"UND_ERR_CONNECT_TIMEOUT",
	"Connect Timeout Error",
	"before secure TLS connection was established",
	"when HTTP Tunneling",
	"^Qoder: connection_failed$",
]);

/**
 * Whether a retryable failure means the provider could not be reached at all.
 * Callers may keep retrying these without consuming the bounded retry budget,
 * waiting for connectivity until the user cancels.
 */
export function isConnectionFailureAssistantError(message: AssistantMessage): boolean {
	return isRetryableAssistantError(message) && CONNECTION_FAILURE_ERROR_PATTERN.test(message.errorMessage!);
}

// Credential/API-key resolution failures that a retry cannot fix: the stored
// secret is missing, expired, or bound to a different account/model. Matching
// stays on bounded wording only (never raw credential material).
const AUTH_RESOLUTION_ERROR_PATTERN = buildProviderErrorPattern([
	"Failed to resolve API key",
	"Failed to resolve credential",
	"API key auth (?:failed|check failed)",
	"No API key found for",
	"No API key for provider",
	"Authentication failed for",
	"credential_expired",
	"credential_unavailable",
	"credential_identity_unavailable",
	"credential_format_invalid",
	"credential_path_",
	"oauth_login_required",
	"oauth_credential_invalid",
	"oauth_refresh_.*login_required",
	"account_changed",
	"account changed",
	"invalid[_ ]api[_ ]key",
]);

/** Whether a non-retryable failure is an auth/API-key resolution error. */
export function isNonRetryableAuthAssistantError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" || !message.errorMessage) return false;
	if (isRetryableAssistantError(message)) return false;
	return (
		NON_RETRYABLE_TERMINAL_AUTH_ERROR_PATTERN.test(message.errorMessage) ||
		AUTH_RESOLUTION_ERROR_PATTERN.test(message.errorMessage)
	);
}
