import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { estimateProjectedContextTokens, shouldCompact } from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness, getAssistantTexts, getUserTexts } from "./suite/harness.ts";

function response(tokens: number) {
	const message = fauxAssistantMessage("ok");
	return { ...message, usage: { ...message.usage, input: tokens, totalTokens: tokens } };
}

function emptyError() {
	return fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded_error" });
}

function estimate(manager: SessionManager) {
	return estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch());
}

describe("compaction after provider recovery", () => {
	it("retains measured usage below the threshold after omitting two empty attempts", () => {
		const manager = SessionManager.inMemory();
		// A long raw tool response can have a much smaller provider-visible projection.
		manager.appendMessage(
			fauxAssistantMessage(fauxToolCall("read", {}, { id: "read-1" }), { stopReason: "toolUse" }),
		);
		manager.appendMessage({
			role: "toolResult",
			toolName: "read",
			toolCallId: "read-1",
			content: [{ type: "text", text: "file".repeat(356_800) }],
			isError: false,
			timestamp: 1,
		});
		manager.appendMessage(response(197_908));
		manager.appendMessage({ role: "user", content: "next".repeat(409), timestamp: 2 });
		const before = estimate(manager);
		for (let retry = 0; retry < 2; retry++) {
			const target = manager.appendMessage(emptyError());
			manager.appendCustomEntry("bookkeeping", { retry });
			manager.appendContextEdit(target, null);
		}

		const after = estimate(manager);
		expect(after).toEqual(before);
		expect(after.tokens).toBe(198_317);
		expect(
			shouldCompact(after.tokens, 272_000, { enabled: true, reserveTokens: 27_200, keepRecentTokens: 20_000 }),
		).toBe(false);
	});

	it.each([
		["partial text", fauxAssistantMessage("partial", { stopReason: "error" })],
		["a tool call", fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "error" })],
		["an aborted reply", fauxAssistantMessage([], { stopReason: "aborted" })],
		["a successful reply", fauxAssistantMessage([])],
	] as const)("must re-estimate after omitting %s", (_name, message) => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(response(20_000));
		manager.appendContextEdit(manager.appendMessage(message), null);
		expect(estimate(manager).usageTokens).toBe(0);
	});

	it("must re-estimate when the omitted error predates the usage anchor", () => {
		const manager = SessionManager.inMemory();
		const earlier = manager.appendMessage(emptyError());
		manager.appendMessage(response(20_000));
		manager.appendContextEdit(earlier, null);
		expect(estimate(manager).usageTokens).toBe(0);
	});

	it.each(["replace", "omit twice", "edit user", "compact"])(
		"must re-estimate on additional changes: %s",
		(action) => {
			const manager = SessionManager.inMemory();
			const user = manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
			manager.appendMessage(response(20_000));
			const target = manager.appendMessage(emptyError());
			manager.appendContextEdit(target, null);
			switch (action) {
				case "replace":
					manager.appendContextEdit(target, { content: "new text" });
					break;
				case "omit twice":
					manager.appendContextEdit(target, null);
					break;
				case "edit user":
					manager.appendContextEdit(user, { content: "corrected" });
					break;
				case "compact":
					manager.appendCompaction("short checkpoint", user, 20_000);
					break;
			}
			expect(estimate(manager).usageTokens).toBe(0);
		},
	);

	it.each([
		{ attempt: "empty", failure: emptyError(), calls: 6, summary: "prepared checkpoint" },
		{
			attempt: "partial",
			failure: fauxAssistantMessage("partial", { stopReason: "error", errorMessage: "overloaded_error" }),
			calls: 7,
			summary: "fresh checkpoint",
		},
	])(
		"selects the right checkpoint after retrying a failed response ($attempt)",
		async ({ failure, calls, summary }) => {
			const harness = await createHarness({
				models: [{ id: "retry-model", contextWindow: 48_000, maxTokens: 1_000 }],
				settings: {
					compaction: { reserveTokens: 8_000, keepRecentTokens: 1_800 },
					retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
				},
			});
			onTestFinished(harness.cleanup);
			harness.setResponses([
				fauxAssistantMessage("old result"),
				fauxAssistantMessage("current result"),
				fauxAssistantMessage("prepared checkpoint"),
				failure,
				fauxAssistantMessage("recovered answer"),
				fauxAssistantMessage("finished"),
				fauxAssistantMessage("fresh checkpoint"),
			]);
			const { session, sessionManager } = harness;
			await session.prompt("a".repeat(116_000));
			await session.prompt("b".repeat(22_000));
			await vi.waitFor(() =>
				expect(
					sessionManager.getBranch().some((e) => e.type === "usage" && e.kind === "compaction_precompute"),
				).toBe(true),
			);
			await session.prompt("continue");
			expect(harness.eventsOfType("auto_retry_start")).toHaveLength(1);
			expect(session.getLastAssistantText()).toBe("recovered answer");
			await session.prompt("c".repeat(26_000));

			expect(harness.faux.state.callCount).toBe(calls);
			const checkpoints = sessionManager.getBranch().filter((e) => e.type === "compaction");
			expect(checkpoints).toHaveLength(1);
			expect(checkpoints[0].summary).toContain(summary);
			if (summary === "prepared checkpoint") {
				expect(getUserTexts(harness)).toContain("continue");
				expect(getAssistantTexts(harness)).toContain("recovered answer");
			}
			expect(session.getLastAssistantText()).toBe("finished");
		},
	);
});

describe("model-aware usage", () => {
	it("does not trigger pre-prompt compaction for a small projection using a previous route's large usage", async () => {
		const harness = await createHarness({
			models: ["first", "second"].map((id) => ({ id, contextWindow: 48_000, maxTokens: 1_000 })),
			settings: { compaction: { reserveTokens: 8_000, keepRecentTokens: 1 } },
			tools: [],
		});
		onTestFinished(harness.cleanup);
		const { session, sessionManager } = harness;
		const first = harness.getModel();
		sessionManager.appendMessage({ role: "user", content: "small input", timestamp: 1 });
		sessionManager.appendMessage({ ...response(45_000), provider: first.provider, model: first.id, api: first.api });
		session.agent.state.messages = sessionManager.buildSessionContext().messages;
		expect(session.getContextUsage()?.tokens).toBe(45_000);

		await session.setModel(harness.getModel("second")!);
		const reestimated = session.getContextUsage()?.tokens;
		harness.setResponses([fauxAssistantMessage("new answer"), fauxAssistantMessage("unexpected extra request")]);
		await session.prompt("continue");
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(session.getLastAssistantText()).toBe("new answer");
		expect(reestimated).toBeLessThan(100);
	});

	it("does not inherit usage across recorded model switches, even after switching back", () => {
		const manager = SessionManager.inMemory();
		const first = response(10_000);
		manager.appendMessage(first);
		manager.appendModelChange("other-provider", first.model);
		manager.appendModelChange(first.provider, first.model);
		expect(estimate(manager).usageTokens).toBe(0);
		manager.appendMessage(response(500));
		expect(estimate(manager).tokens).toBe(500);
	});

	it.each(["provider", "id"])("discards the old measured usage on a change of %s", (field) => {
		const manager = SessionManager.inMemory();
		const message = response(100_000);
		manager.appendMessage(message);
		const current = { provider: message.provider, id: message.model };
		const projection = manager.buildSessionProjection();
		const branch = manager.getBranch();
		expect(estimateProjectedContextTokens(projection, branch, current).tokens).toBe(100_000);
		expect(estimateProjectedContextTokens(projection, branch, { ...current, [field]: "other" }).usageTokens).toBe(0);
	});
});
