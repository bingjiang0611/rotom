import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import {
	isNonRetryableAuthAssistantError,
	isNonRetryableLimitAssistantError,
	isRetryableAssistantError,
	retryAssistantCall,
} from "../src/utils/retry.ts";

const error = (errorMessage: string) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

describe("Qoder and account-limit terminal classification", () => {
	it("fails fast with 0 retries for BalanceError arriving with HTTP 500", async () => {
		const message = "[There are no suitable services.] upstream returned 500 BalanceError";
		expect(isRetryableAssistantError(error(message))).toBe(false);
		expect(isNonRetryableLimitAssistantError(error(message))).toBe(true);
		const produce = vi.fn(async () => error(message));
		const onRetryScheduled = vi.fn();
		const result = await retryAssistantCall(
			produce,
			{ enabled: true, maxRetries: 4, baseDelayMs: 0 },
			undefined,
			{ onRetryScheduled },
		);
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
		expect(result.errorMessage).toContain("BalanceError");
	});

	it.each([
		"Qoder: upstream_error_frame_401",
		"Qoder: upstream_error_frame_402",
		"Qoder: upstream_error_frame_403",
		"Qoder: upstream_error_frame_quota",
		"Qoder: upstream_error_frame_auth",
		"Qoder: upstream_error_frame_permission",
		"Qoder: http_401",
		"Qoder: http_402",
		"Qoder: http_403",
		"Qoder: quota_exceeded",
		"Qoder: credential_expired_login_with_qodercli",
		"Qoder: account_changed_start_new_session",
	])("fails fast with 0 retries for terminal code: %s", async (errorMessage) => {
		expect(isRetryableAssistantError(error(errorMessage))).toBe(false);
		const produce = vi.fn(async () => error(errorMessage));
		const onRetryScheduled = vi.fn();
		await retryAssistantCall(produce, { enabled: true, maxRetries: 4, baseDelayMs: 0 }, undefined, {
			onRetryScheduled,
		});
		expect(produce).toHaveBeenCalledTimes(1);
		expect(onRetryScheduled).not.toHaveBeenCalled();
	});

	it("keeps transient/unspecified Qoder frames bounded-retryable", async () => {
		expect(isRetryableAssistantError(error("Qoder: upstream_error_frame"))).toBe(true);
		expect(isRetryableAssistantError(error("Qoder: request_failed_before_output"))).toBe(true);
		let calls = 0;
		const produce = vi.fn(async () => {
			calls++;
			return calls === 1 ? error("Qoder: upstream_error_frame") : fauxAssistantMessage("recovered");
		});
		await retryAssistantCall(produce, { enabled: true, maxRetries: 2, baseDelayMs: 0 }, undefined);
		expect(produce).toHaveBeenCalledTimes(2);
	});

	it.each(["Qoder: credential_unavailable", "Qoder: credential_identity_unavailable", "Qoder: credential_format_invalid"])(
		"matches Qoder credential terminal code as non-retryable: %s",
		(errorMessage) => {
			expect(isRetryableAssistantError(error(errorMessage))).toBe(false);
			expect(isNonRetryableAuthAssistantError(error(errorMessage))).toBe(true);
		},
	);

	it("classifies non-retryable credential resolution failures for the session breaker", () => {
		expect(isNonRetryableAuthAssistantError(error('Failed to resolve API key for provider "anthropic"'))).toBe(true);
		expect(isNonRetryableAuthAssistantError(error("Qoder: credential_expired_login_with_qodercli"))).toBe(true);
		expect(isNonRetryableAuthAssistantError(error("Qoder: account_changed_start_new_session"))).toBe(true);
		expect(isNonRetryableAuthAssistantError(error("Qoder: upstream_error_frame"))).toBe(false);
		expect(isNonRetryableAuthAssistantError(error("500 Failed to resolve API key"))).toBe(false);
		expect(isNonRetryableAuthAssistantError(fauxAssistantMessage("ok"))).toBe(false);
	});
});
