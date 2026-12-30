import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createHarness } from "./harness.ts";

describe("foreground checkpoint capacity", () => {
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
