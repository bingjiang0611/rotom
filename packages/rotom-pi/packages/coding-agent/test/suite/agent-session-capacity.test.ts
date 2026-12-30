import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished } from "vitest";
import { createHarness } from "./harness.ts";

it.each([24576, 32768, 64000])(
	"fits the default retained tail to a %i model without changing the user's settings",
	async (contextWindow) => {
		const h = await createHarness({
			models: [{ id: "window", contextWindow, maxTokens: 2048 }],
			tools: [],
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
		});
		onTestFinished(h.cleanup);
		for (let i = 0; i < 25; i++) {
			h.sessionManager.appendMessage({ role: "user", content: `row-${i}${"o".repeat(3900)}`, timestamp: i });
			h.sessionManager.appendMessage(fauxAssistantMessage("short"));
		}
		const settings = h.settingsManager.getCompactionSettings(h.session.model);
		h.setResponses([fauxAssistantMessage("## Goal\nContinue."), fauxAssistantMessage("## Goal\nContinue.")]);
		const result = await h.session.compact();
		expect(result.estimatedTokensAfter).toBeLessThan(contextWindow - settings.reserveTokens);
		expect(h.sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(1);
		const count = h.session.messages.filter((m) => m.role === "user").length;
		expect(count).toBeGreaterThan(0);
		if (contextWindow === 64000) expect(count).toBe(21);
		expect(h.settingsManager.getCompactionSettings(h.session.model)).toEqual(settings);
	},
);

it.each([
	[24576, 20000, 13900],
	[32768, 20000, 13900],
	[32768, 16000, 4000],
])(
	"uses a complete recent turn when the crossing row consumes summary space (%i, %i, %i)",
	async (window, keep, size) => {
		const h = await createHarness({
			models: [{ id: "window", contextWindow: window, maxTokens: 4096 }],
			tools: [],
			settings: { compaction: { enabled: false, keepRecentTokens: keep }, retry: { enabled: false } },
		});
		onTestFinished(h.cleanup);
		for (let i = 0; i < 25; i++) {
			h.sessionManager.appendMessage({ role: "user", content: `row-${i}${"o".repeat(3900)}`, timestamp: i });
			h.sessionManager.appendMessage(fauxAssistantMessage("short"));
		}
		const body = `## Goal\n${"G".repeat(size)}`;
		h.setResponses([fauxAssistantMessage(body), fauxAssistantMessage(body)]);
		const result = await h.session.compact();
		expect(result.summary).toContain(body);
		expect(result.estimatedTokensAfter).toBeLessThan(
			window - h.settingsManager.getCompactionReserveTokens(h.session.model),
		);
		expect(h.faux.state.callCount).toBe(1);
		expect(JSON.stringify(h.session.messages)).toContain("row-24");
		expect(h.settingsManager.getCompactionKeepRecentTokens(h.session.model)).toBe(keep);
	},
);

it.each([false, true])(
	"keeps an entire undelivered tool batch before the next request (boundary notice %s)",
	async (notice) => {
		const markers = ["ONLY-FIRST-RECEIPT", "ONLY-SECOND-RECEIPT"];
		const h = await createHarness({
			models: [{ id: "window", contextWindow: 5000, maxTokens: 1024 }],
			tools: [
				{
					name: "sample",
					label: "sample",
					description: "sample",
					parameters: Type.Object({}),
					async execute(id) {
						return {
							content: [
								{ type: "text", text: "x".repeat(1550) + markers[id === "c0" ? 0 : 1] + "y".repeat(1550) },
							],
							details: {},
						};
					},
				},
			],
			settings: {
				compaction: { enabled: true, keepRecentTokens: 300, reserveTokens: 1200 },
				retry: { enabled: false },
			},
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", (e) =>
						notice && e.toolResults.length
							? {
									entries: [
										{ type: "custom_message", customType: "notice", content: "keep working", display: false },
									],
								}
							: undefined,
					);
					pi.on("session_before_compact", () => {});
				},
			],
		});
		onTestFinished(h.cleanup);
		const sent: string[] = [];
		const stream = h.session.agent.streamFunction;
		h.session.agent.streamFunction = (model, ctx, options) => {
			if (getCurrentTools(ctx.messages).length) sent.push(JSON.stringify(ctx.messages));
			return stream(model, ctx, options);
		};
		h.setResponses([
			fauxAssistantMessage("ok"),
			fauxAssistantMessage(
				markers.map((_, i) => fauxToolCall("sample", {}, { id: `c${i}` })),
				{ stopReason: "toolUse" },
			),
			...Array.from({ length: 5 }, () => fauxAssistantMessage("## Goal\nContinue.")),
		]);
		await h.session.prompt("a".repeat(8000));
		await h.session.prompt("get samples");
		expect(h.eventsOfType("compaction_end").map((e) => e.outcome)).toEqual(["compacted"]);
		for (const marker of markers) expect(sent.at(-1)).toContain(marker);
		if (notice) expect(sent.at(-1)).toContain("keep working");
	},
);

it("allows a dispatched tool result to enter history once a terminal error remains visible", async () => {
	const h = await createHarness({
		models: [{ id: "window", contextWindow: 8000, maxTokens: 1000 }],
		settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1000 }, retry: { enabled: false } },
	});
	onTestFinished(h.cleanup);
	const s = h.sessionManager;
	s.appendMessage({ role: "user", content: "Run once.", timestamp: 1 });
	s.appendMessage(fauxAssistantMessage(fauxToolCall("record_effect", {}, { id: "c" }), { stopReason: "toolUse" }));
	s.appendMessage({
		role: "toolResult",
		toolName: "record_effect",
		toolCallId: "c",
		content: [{ type: "text", text: "Effect recorded.\n".repeat(2000) }],
		isError: false,
		timestamp: 2,
	});
	const exhausted = s.appendMessage(fauxAssistantMessage("", { stopReason: "error", errorMessage: "fetch failed" }));
	h.setResponses([fauxAssistantMessage("## Goal\nEffect completed. Preserve the receipt.")]);
	const result = await h.session.compact();
	expect(result.firstKeptEntryId).toBe(exhausted);
	expect(result.estimatedTokensAfter).toBeLessThan(7000);
	expect(h.session.messages.some((m) => m.role === "toolResult")).toBe(false);
});

describe("foreground checkpoint capacity", () => {
	it("keeps an undelivered receipt and mandatory sections by trimming completed work to the remaining room", async () => {
		const h = await createHarness({
			models: [{ id: "window", contextWindow: 6000, maxTokens: 4096 }],
			tools: [],
			settings: {
				compaction: { enabled: false, keepRecentTokens: 300, reserveTokens: 1000 },
				retry: { enabled: false },
			},
		});
		onTestFinished(h.cleanup);
		const s = h.sessionManager;
		s.appendMessage({ role: "user", content: "Never resubmit.", timestamp: 1 });
		s.appendMessage(fauxAssistantMessage("previous work"));
		s.appendMessage({ role: "user", content: "Check the result.", timestamp: 2 });
		const call = s.appendMessage(
			fauxAssistantMessage(fauxToolCall("status", {}, { id: "pending" }), { stopReason: "toolUse" }),
		);
		const receipt = `${"x".repeat(11700)}RECEIPT-42`;
		s.appendMessage({
			role: "toolResult",
			toolName: "status",
			toolCallId: "pending",
			content: [{ type: "text", text: receipt }],
			isError: false,
			timestamp: 3,
		});
		h.setResponses([
			fauxAssistantMessage(
				"## Goal\nKeep data.\n## Progress\n### Done\n" +
					"old ".repeat(3000) +
					"\n### In Progress\nCheck the ledger.\n### Blocked\nAwaiting confirmation.",
			),
			fauxAssistantMessage("## Original Request\nInspect the receipt."),
		]);
		const result = await h.session.compact();
		expect(result.firstKeptEntryId).toBe(call);
		expect(result.estimatedTokensAfter).toBeLessThan(5000);
		for (const text of [
			"Never resubmit.",
			"Check the ledger.",
			"Awaiting confirmation.",
			"Inspect the receipt.",
			"omitted",
		]) {
			expect(result.summary).toContain(text);
		}
		expect(JSON.stringify(h.session.messages)).toContain(receipt);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("does not request a summary when the protected tail alone exceeds the available window", async () => {
		const h = await createHarness({
			models: [{ id: "window", contextWindow: 6000, maxTokens: 4096 }],
			tools: [],
			settings: { compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1000 } },
		});
		onTestFinished(h.cleanup);
		h.sessionManager.appendMessage({ role: "user", content: "Keep this history.", timestamp: 1 });
		h.sessionManager.appendMessage(fauxAssistantMessage("done"));
		h.sessionManager.appendMessage({ role: "user", content: "x".repeat(20000), timestamp: 2 });
		h.setResponses([fauxAssistantMessage("## Goal\nReview the request.")]);
		await expect(h.session.compact()).rejects.toThrow(/budget/u);
		expect(h.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(false);
		expect(h.faux.state.callCount).toBe(0);
	});

	for (const reason of ["manual", "threshold"] as const) {
		for (const oversized of [true, false]) {
			it(`${reason} ${oversized ? "rejects an oversized" : "commits a fitting"} summary plus retained tail`, async () => {
				const contextWindow = 6000;
				const compaction = { enabled: reason === "threshold", reserveTokens: 1000, keepRecentTokens: 3000 };
				const before: number[] = [];
				const harness = await createHarness({
					models: [{ id: "small-window", contextWindow, maxTokens: 4096 }],
					tools: [],
					settings: { compaction, retry: { enabled: false } },
					// A before hook without speculative admission keeps this on the foreground path.
					extensionFactories: [
						(pi) => {
							pi.on("session_before_compact", ({ preparation }) => {
								before.push(preparation.tokensBefore);
							});
						},
					],
				});
				onTestFinished(harness.cleanup);
				let reported = 0;
				const source = harness.session.agent.streamFunction;
				harness.session.agent.streamFunction = async (...args) => {
					const stream = await source(...args);
					void stream.result().then(({ usage }) => {
						reported += usage.totalTokens;
					});
					return stream;
				};
				const tail = "n".repeat(11700);
				harness.setResponses([
					fauxAssistantMessage("ok"),
					fauxAssistantMessage("tail".repeat(300)),
					// Both summaries are complete and under the character cap. Only the combined view can overflow.
					fauxAssistantMessage(`## Goal\n${oversized ? "X".repeat(13900) : "Continue"}`),
				]);
				await harness.session.prompt(`old ${"x".repeat(8000)}`);
				await harness.session.prompt(tail);
				if (reason === "manual") {
					const result = harness.session.compact();
					if (oversized) await expect(result).rejects.toThrow();
					else await result;
				}

				expect(before).toHaveLength(1);
				expect(before[0]).toBeGreaterThan(contextWindow - compaction.reserveTokens);
				expect(before[0]).toBeLessThan(contextWindow);
				expect(harness.faux.state.callCount).toBe(3);
				expect(reported).toBeGreaterThan(before[0]);
				expect(harness.session.getSessionStats().tokens.total).toBe(reported);
				const ends = harness.eventsOfType("compaction_end");
				expect(ends).toHaveLength(1);
				expect(ends[0]).toMatchObject({ reason, outcome: oversized ? "failed" : "compacted", aborted: false });
				const entries = harness.sessionManager.getBranch();
				expect(entries.filter((e) => e.type === "compaction")).toHaveLength(oversized ? 0 : 1);
				const projected = JSON.stringify(harness.sessionManager.buildSessionProjection().messages);
				expect(projected).toContain(tail);
				if (oversized) {
					expect(projected).toContain("x".repeat(8000));
					expect(ends[0].result).toBeUndefined();
				} else {
					expect(ends[0].result?.estimatedTokensAfter).toBeLessThan(contextWindow - compaction.reserveTokens);
					expect(projected).toContain("Continue");
				}
			});
		}
	}
});

describe("foreground checkpoint accounting and branch identity", () => {
	it("does not commit an in-flight summary or charge its receipts to a sibling branch", async () => {
		const h = await createHarness({ tools: [], settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
		onTestFinished(h.cleanup);
		const manager = h.sessionManager;
		const root = manager.appendMessage({ role: "user", content: "shared", timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage("ack"));
		manager.appendMessage({ role: "user", content: "private task", timestamp: 2 });
		manager.appendMessage(fauxAssistantMessage("ack"));
		manager.appendMessage({ role: "user", content: "tail", timestamp: 3 });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		h.setResponses([
			() => {
				started.resolve();
				return release.promise;
			},
		]);
		const pending = h.session.compact();
		await started.promise;
		manager.branch(root);
		manager.appendMessage({ role: "user", content: "sibling task", timestamp: 4 });
		release.resolve(fauxAssistantMessage("## Goal\nPrivate on another branch"));
		await expect(pending).rejects.toThrow();
		expect(manager.getBranch().map((entry) => entry.type)).toEqual(["message", "message"]);
		const current = JSON.stringify(manager.buildSessionProjection().messages);
		expect(current).toContain("sibling task");
		expect(current).not.toContain("private task");
	});

	for (const mode of ["history", "prefix", "retry", "success"] as const) {
		it(`records both split-turn streams exactly once on ${mode}`, async () => {
			const h = await createHarness({
				tools: [],
				settings: {
					compaction: { enabled: false, keepRecentTokens: 1 },
					retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
				},
			});
			onTestFinished(h.cleanup);
			h.setResponses([fauxAssistantMessage("old answer"), fauxAssistantMessage("tail")]);
			await h.session.prompt("old task");
			await h.session.prompt("new task");
			const previous = h.session.getSessionStats().tokens.total;
			const calls: string[] = [];
			h.session.agent.streamFunction = (model, context) => {
				const part = JSON.stringify(context.messages).includes("new task") ? "prefix" : "history";
				const firstFails = mode === "retry" && part === "history" && !calls.includes(part);
				calls.push(part);
				const stream = createAssistantMessageEventStream();
				const tokens = firstFails ? 39 : part === "history" ? 40 : 10;
				const original = fauxAssistantMessage(mode === part ? "## Goal" : "## Goal\nContinue.");
				const message = {
					...original,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...original.usage, input: tokens, totalTokens: tokens },
				};
				if (firstFails) {
					stream.push({
						type: "error",
						reason: "error",
						error: { ...message, stopReason: "error", errorMessage: "503 Service Unavailable" },
					});
				} else {
					stream.push({ type: "done", reason: "stop", message });
				}
				return stream;
			};
			const invalid = mode === "history" || mode === "prefix";
			const result = h.session.compact();
			if (invalid) await expect(result).rejects.toThrow();
			else await result;
			expect(calls.filter((part) => part === "history")).toHaveLength(mode === "retry" ? 2 : 1);
			expect(calls.filter((part) => part === "prefix")).toHaveLength(1);
			expect(h.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
				invalid ? 0 : 1,
			);
			expect(h.session.getSessionStats().tokens.total - previous).toBe(mode === "retry" ? 89 : 50);
		});
	}
});
