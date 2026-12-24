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
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxConnectionRetries: 1 } },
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

	it("treats explicit 0 as unlimited for both connection retry settings", async () => {
		for (const retry of [
			{ enabled: true, maxRetries: 1, baseDelayMs: 1, maxConnectionRetries: 0 },
			{ enabled: true, maxRetries: 1, baseDelayMs: 1, maxHeadlessConnectionRetries: 0 },
		]) {
			const harness = await createHarness({ settings: { retry } });
			track(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: offline }),
				fauxAssistantMessage("back online"),
			]);

			await harness.session.prompt("test");

			expect(harness.faux.state.callCount).toBe(5);
			expect(harness.eventsOfType("auto_retry_start")).toMatchObject([
				{ attempt: 1, maxAttempts: 0, waitingForNetwork: true },
				{ attempt: 2, maxAttempts: 0, waitingForNetwork: true },
				{ attempt: 3, maxAttempts: 0, waitingForNetwork: true },
				{ attempt: 4, maxAttempts: 0, waitingForNetwork: true },
			]);
		}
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

		await harness.session.prompt("first", { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);

		await harness.session.prompt("second", { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);

		await harness.session.prompt("third", { source: "extension" });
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

		for (let i = 0; i < 5; i++) await harness.session.prompt(`turn ${i}`, { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);

		await harness.session.prompt("after success 1", { source: "extension" });
		await harness.session.prompt("after success 2", { source: "extension" });
		await harness.session.prompt("after success 3", { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toMatchObject([{ attempts: 3 }]);
	});

	it("annotates before message_end, persists the trip, and blocks the next dispatch", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
		]);

		for (const prompt of ["first", "second", "third"]) await harness.session.prompt(prompt, { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toMatchObject([{ attempts: 3 }]);

		const lastMessageEnd = harness
			.eventsOfType("message_end")
			.filter((event) => event.message.role === "assistant")
			.at(-1);
		expect(lastMessageEnd?.message.role === "assistant" ? lastMessageEnd.message.errorMessage : undefined).toContain(
			"Authentication circuit breaker tripped",
		);
		const persisted = harness.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
		expect(persisted.at(-1)?.errorMessage).toContain("Authentication circuit breaker tripped");

		const before = harness.faux.state.callCount;
		await expect(harness.session.prompt("blocked", { source: "extension" })).rejects.toThrow(/Authentication circuit breaker tripped/u);
		expect(harness.faux.state.callCount).toBe(before);
	});

	it("resets the auth failure streak on non-auth errors and aborted turns", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider returned malformed response" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "aborted" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
		]);

		for (let index = 0; index < 8; index++) await harness.session.prompt(`turn ${index}`, { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toEqual([]);
		await harness.session.prompt("turn 8", { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toMatchObject([{ attempts: 3 }]);
	});

	it("lets a user-initiated interactive prompt recover on the same model after /login or credential repair", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("recovered on the same model"),
		]);
		for (const prompt of ["one", "two", "three"]) await harness.session.prompt(prompt, { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toMatchObject([{ attempts: 3 }]);
		const before = harness.faux.state.callCount;
		await expect(harness.session.prompt("still blocked", { source: "extension" })).rejects.toThrow(/Authentication circuit breaker tripped/u);
		expect(harness.faux.state.callCount).toBe(before);
		// The user fixed credentials and submitted a new interactive prompt: the same
		// model must be tried again instead of staying permanently blocked.
		await harness.session.prompt("retry after /login");
		expect(harness.faux.state.callCount).toBe(before + 1);
		expect(harness.session.model?.id).toBeTruthy();
	});

	it("explicit reset clears the breaker for an extension-driven retry", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } } });
		track(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: authFailure }),
			fauxAssistantMessage("recovered after explicit reset"),
		]);
		for (const prompt of ["one", "two", "three"]) await harness.session.prompt(prompt, { source: "extension" });
		expect(harness.eventsOfType("auth_circuit_breaker_tripped")).toMatchObject([{ attempts: 3 }]);
		harness.session.resetAuthCircuitBreaker();
		await harness.session.prompt("after credential write", { source: "extension" });
		expect(harness.faux.state.callCount).toBe(4);
	});
});
