import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createHarness } from "./harness.ts";

const settings = { compaction: { reserveTokens: 8000, keepRecentTokens: 300 }, retry: { enabled: false } };
const models = [{ id: "trial", contextWindow: 48000, maxTokens: 1024 }];

describe("context manager admission and finalization", () => {
	for (const mode of ["defer", "invalid", "cancel", "custom", "manual"] as const) {
		it(`resolves ${mode} only after extension admission`, async () => {
			const phases: string[] = [];
			const harness = await createHarness({
				settings,
				models,
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							phases.push("observe");
							event.deferOffload?.(async (view) => {
								expect(view.isCurrent()).toBe(true);
								expect(view.contextWindow).toBe(48000);
								phases.push("commit");
								if (mode === "invalid") return { entryId: "not-on-branch", estimatedTokensAfter: 0 };
								pi.appendEntry("fixture-receipt", { version: 1 });
								return { entryId: harness.sessionManager.getLeafId()!, estimatedTokensAfter: 12000 };
							});
						});
						pi.on("session_compact_deferred", (e) => {
							phases.push(`deferred:${e.estimatedTokensAfter}`);
						});
						pi.on("session_compact_failed", (e) => {
							phases.push(e.aborted ? "cancelled" : "failed");
						});
						pi.on("session_compact", () => {
							phases.push("compacted");
						});
					},
					(pi) =>
						pi.on("session_before_compact", (e) => {
							phases.push("policy");
							if (mode === "cancel") return { cancel: true };
							if (mode === "custom")
								return {
									compaction: {
										summary: "hook checkpoint",
										firstKeptEntryId: e.preparation.firstKeptEntryId,
										tokensBefore: e.preparation.tokensBefore,
									},
								};
						}),
				],
			});
			onTestFinished(harness.cleanup);
			harness.setResponses([
				fauxAssistantMessage("read"),
				fauxAssistantMessage("answer"),
				fauxAssistantMessage("summary"),
			]);
			await harness.session.prompt(`old ${"x".repeat(110000)}`);
			await harness.session.prompt(`new ${"y".repeat(mode === "manual" ? 4000 : 60000)}`);
			if (mode === "manual") await harness.session.compact();
			const expected =
				mode === "defer"
					? ["commit", "deferred:12000"]
					: mode === "invalid"
						? ["commit", "compacted"]
						: mode === "cancel"
							? ["cancelled"]
							: ["compacted"];
			expect(phases).toEqual(["observe", "policy", ...expected]);
			const ends = harness.eventsOfType("compaction_end");
			expect(ends).toHaveLength(1);
			expect(ends[0].outcome).toBe(mode === "defer" ? "deferred" : expected.at(-1));
			expect(harness.sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(
				mode === "defer" || mode === "cancel" ? 0 : 1,
			);
		});
	}
	it("selects a cut using the request view without changing stored results or calling the request hook", async () => {
		const large = "content".repeat(1700);
		let actual = 0;
		const h = await createHarness({
			settings: { compaction: { ...settings.compaction, keepRecentTokens: 2200 } },
			models,
			extensionFactories: [
				(pi) => {
					pi.on("context", () => {
						actual++;
					});
					pi.on("session_compaction_projection", ({ messages }) =>
						messages.map((m) =>
							m.role === "toolResult" ? { ...m, content: [{ type: "text" as const, text: "pointer" }] } : m,
						),
					);
					pi.on("session_before_compact", (e) => {
						expect(e.preparation.firstKeptEntryId).toBe(kept);
						return { cancel: true };
					});
				},
			],
		});
		onTestFinished(h.cleanup);
		const manager = h.sessionManager;
		manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage("old answer"));
		const kept = manager.appendMessage({ role: "user", content: "k".repeat(10000), timestamp: 2 });
		manager.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, { id: "read-1" })));
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "read-1",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: large }],
			timestamp: 3,
		});
		manager.appendMessage(fauxAssistantMessage("recent"));
		await expect(h.session.compact()).rejects.toThrow(/cancel/i);
		expect(JSON.stringify(manager.getBranch())).toContain(large);
		expect(actual).toBe(0);
	});
});

it("reconsiders a provider receipt after the tool needed for its short view is disabled", async () => {
	const h = await createHarness({
		models,
		settings,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_projection", (e) =>
					e.canCallTool("read")
						? e.messages.map((m) =>
								m.role === "toolResult" ? { ...m, content: [{ type: "text" as const, text: "pointer" }] } : m,
							)
						: e.messages,
				);
			},
		],
	});
	onTestFinished(h.cleanup);
	const s = h.sessionManager;
	const model = h.session.model!;
	h.session.setActiveToolsByName(["read"]);
	s.appendMessage({
		role: "system",
		content: "",
		toolsAdded: [{ name: "read", description: "lookup", parameters: { type: "object", properties: {} } }],
		timestamp: 1,
	});
	s.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, { id: "one" })));
	s.appendMessage({
		role: "toolResult",
		toolCallId: "one",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "a".repeat(200000) }],
		timestamp: 1,
	});
	const answer = fauxAssistantMessage("seen");
	s.appendMessage({
		...answer,
		provider: model.provider,
		model: model.id,
		usage: { ...answer.usage, totalTokens: 100 },
	});
	expect(h.session.getContextUsage()?.tokens).toBe(100);
	h.session.setActiveToolsByName([]);
	expect(h.session.getContextUsage()?.tokens).toBeGreaterThan(49000);
});

it("rechecks capacity before sending a recovered branch whose short views are no longer available", async () => {
	let unavailable = false;
	const h = await createHarness({
		models,
		settings,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_projection", (view) => {
					if (unavailable) view.invalidateUsage?.();
					return view.messages;
				});
			},
		],
	});
	onTestFinished(h.cleanup);
	const s = h.sessionManager;
	const model = h.session.model!;
	s.appendMessage({ role: "user", content: "inspect", timestamp: 1 });
	s.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, { id: "log" })));
	s.appendMessage({
		role: "toolResult",
		toolCallId: "log",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "z".repeat(200000) }],
		timestamp: 2,
	});
	const answer = fauxAssistantMessage("ack");
	s.appendMessage({
		...answer,
		provider: model.provider,
		model: model.id,
		usage: { ...answer.usage, totalTokens: 100 },
	});
	expect(h.session.getContextUsage()?.tokens).toBe(100);
	unavailable = true;
	expect(h.session.getContextUsage()?.tokens).toBeGreaterThan(49000);
	const dispatched: boolean[] = [];
	const stream = h.session.agent.streamFunction;
	h.session.agent.streamFunction = (selected, context, options) => {
		dispatched.push(context.messages.some((m) => m.role === "toolResult"));
		return stream(selected, context, options);
	};
	h.setResponses([
		fauxAssistantMessage("## Goal\ninspect"),
		fauxAssistantMessage("ack"),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("proceed");
	expect(dispatched.length).toBeGreaterThan(1);
	expect(dispatched).not.toContain(true);
	expect(h.eventsOfType("compaction_end").map((e) => e.outcome)).toEqual(["compacted"]);
	expect(h.session.messages.some((m) => m.role === "toolResult")).toBe(false);
});

it("uses an in-memory preview for speculative admission, then checks storage at commit", async () => {
	const storage: boolean[] = [];
	const h = await createHarness({
		models,
		settings,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_projection", (view) => {
					storage.push(!view.memoryOnly);
					return view.messages;
				});
			},
		],
	});
	onTestFinished(h.cleanup);
	h.setResponses(["old", "current", "cached summary", "next"].map((text) => fauxAssistantMessage(text)));
	await h.session.prompt("a".repeat(116000));
	await h.session.prompt("b".repeat(22000));
	expect(storage).toEqual([false]);
	await h.session.prompt("d".repeat(26000));
	expect(h.eventsOfType("compaction_end")).toHaveLength(1);
	expect(storage.slice(1)).toContain(true);
});

it("does not rerender a tool-free history to display an unchanged measured count", async () => {
	let projections = 0;
	const h = await createHarness({
		models,
		settings,
		extensionFactories: [
			(pi) => {
				pi.on("session_compaction_projection", (view) => {
					projections++;
					return view.messages;
				});
			},
		],
	});
	onTestFinished(h.cleanup);
	h.setResponses([fauxAssistantMessage("ok")]);
	await h.session.prompt("Count once");
	const first = h.session.getContextUsage()?.tokens;
	projections = 0;
	for (let i = 0; i < 5; i++) expect(h.session.getContextUsage()?.tokens).toBe(first);
	expect(projections).toBe(0);
});
