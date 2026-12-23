import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./suite/harness.ts";

const offline = "fetch failed (caused by: getaddrinfo ENOTFOUND chatgpt.com)";
const authFailure = 'API key auth failed for provider anthropic: Failed to resolve API key for provider "anthropic"';

function track(harness: Harness): void {
	harnesses.push(harness);
}

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

describe("AgentSession connection retry bounds", () => {
	it("bounds headless connection retries to maxHeadlessConnectionRetries (3) and fails cleanly", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } } });
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(4);
		expect(
			harness.eventsOfType("auto_retry_start").map((event) => [event.attempt, event.maxAttempts, event.waitingForNetwork]),
		).toEqual([
			[1, 3, true],
			[2, 3, true],
			[3, 3, true],
		]);
		expect(harness.session.retryAttempt).toBe(0);
		expect(harness.session.isRetrying).toBe(false);
	});

	it("keeps TUI connection retries unbounded unless configured", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
		track(harness);
		await harness.session.bindExtensions({ mode: "tui" });
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("back online"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(5);
		expect(
			harness.eventsOfType("auto_retry_start").map((event) => [event.attempt, event.maxAttempts, event.waitingForNetwork]),
		).toEqual([
			[1, 0, true],
			[2, 0, true],
			[3, 0, true],
			[4, 0, true],
		]);
	});

	it("honors an explicit maxConnectionRetries in headless mode", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxConnectionRetries: 1 } as never },
		});
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start")).toMatchObject([
			{ attempt: 1, maxAttempts: 1, waitingForNetwork: true },
		]);
	});
});

describe("AgentSession auth resolution circuit breaker", () => {
	it("trips after 3 consecutive identical auth resolution failures and emits a structured signal", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
		]);

		await harness.session.prompt("first");
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);

		await harness.session.prompt("second");
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);

		await harness.session.prompt("third");
		const trips = harness.eventsOfType("auth_circuit_breaker_tripped");
		expect(trips).toHaveLength(1);
		expect(trips[0]).toMatchObject({ attempts: 3 });
		expect(trips[0].errorMessage).toContain("Authentication circuit breaker tripped");
		expect(trips[0].errorMessage).toContain("switch models");
		expect(trips[0].errorMessage).toContain("Failed to resolve API key");
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it("resets the breaker on a successful turn and ignores differing auth errors", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		track(harness);
		const otherAuthFailure = "Qoder: credential_expired_login_with_qodercli";
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: otherAuthFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: otherAuthFailure }),
			fauxAssistantMessage("ok"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
		]);

		for (let i = 0; i < 5; i++) await harness.session.prompt(`turn ${i}`);
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);

		await harness.session.prompt("after success 1");
		await harness.session.prompt("after success 2");
		await harness.session.prompt("after success 3");
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toMatchObject([{ attempts: 3 }]);
	});
});
