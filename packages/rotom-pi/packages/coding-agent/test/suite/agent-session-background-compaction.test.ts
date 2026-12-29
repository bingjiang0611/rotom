import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { FauxResponseStep } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHarness, getMessageText, type HarnessOptions } from "./harness.ts";

// With a 40k threshold, the old history is below the precompute band. The next prompt enters it,
// and only the tool result takes us over the threshold. It also moves the ordinary cut past that prompt.
const old = `old task ${"a".repeat(116000)}`;
const recent = `current task ${"b".repeat(22000)}`;
const largeResult = `tool output ${"c".repeat(26000)}`;
const models = ["faux-1", "faux-2"].map((id) => ({ id, contextWindow: 48000, maxTokens: 1000 }));
const compaction = { reserveTokens: 8000, keepRecentTokens: 1800 };

async function startToolTurn({
	enabled,
	expectPrecompute = enabled !== false,
	result = largeResult,
	secondTool = false,
	extensionFactories,
}: {
	enabled?: boolean;
	expectPrecompute?: boolean;
	result?: string;
	secondTool?: boolean;
	extensionFactories?: HarnessOptions["extensionFactories"];
} = {}) {
	const toolStarted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const releaseSummary = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
	const summaries: Array<{ context: TranscriptContext; signal?: AbortSignal }> = [];
	const continuations: TranscriptContext[] = [];
	const updates: Array<{ phase: string; reason?: string; totalTokens?: number }> = [];
	const after: Array<number | undefined> = [];
	const harness = await createHarness({
		models,
		settings: {
			compaction: { ...compaction, enabled },
			retry: { enabled: false },
		},
		tools: [
			{
				name: "slow",
				label: "Slow",
				description: "Returns a result after release",
				parameters: Type.Object({}),
				async execute() {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: result }], details: {} };
				},
			},
		],
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", () => undefined);
				pi.on("session_compaction_precompute", (event) => {
					event.observe?.((update) => {
						updates.push(update);
					});
					return true;
				});
				pi.on("session_compact", (event) => {
					after.push(event.estimatedTokensAfter);
				});
			},
			...(extensionFactories ?? []),
		],
	});
	const respond: FauxResponseStep = (context, options) => {
		if (getCurrentTools(context.messages).length > 0) {
			continuations.push(context);
			if (secondTool && continuations.length === 1) {
				return fauxAssistantMessage(fauxToolCall("slow", {}), { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("finished");
		}
		summaries.push({ context, signal: options?.signal });
		return summaries.length === 1 ? releaseSummary.promise : fauxAssistantMessage("fresh summary");
	};
	harness.setResponses([
		fauxAssistantMessage("old answer"),
		fauxAssistantMessage(fauxToolCall("slow", {}, { id: "read-1" }), { stopReason: "toolUse" }),
		respond,
		respond,
		respond,
		respond,
	]);
	const { session, sessionManager, eventsOfType } = harness;
	const stream = session.agent.streamFunction;
	let providerTokens = 0;
	const summaryModels: string[] = [];
	session.agent.streamFunction = async (...args) => {
		if (!getCurrentTools(args[1].messages).length) summaryModels.push(args[0].id);
		const response = await stream(...args);
		void response.result().then(({ usage }) => {
			providerTokens += usage.totalTokens;
		});
		return response;
	};
	const checkUsage = () => expect(session.getSessionStats().tokens.total).toBe(providerTokens);
	await session.prompt(old);
	const run = session.prompt(recent);
	onTestFinished(async () => {
		releaseTool.resolve();
		releaseSummary.resolve(fauxAssistantMessage("released during cleanup"));
		try {
			await run;
		} finally {
			harness.cleanup();
		}
	});
	await toolStarted.promise;
	if (expectPrecompute) await vi.waitFor(() => expect(summaries).toHaveLength(1));
	const checkpoints = () => sessionManager.getBranch().filter((entry) => entry.type === "compaction");
	return {
		session,
		sessionManager,
		eventsOfType,
		summaries,
		summaryModels,
		continuations,
		checkpoints,
		checkUsage,
		updates,
		after,
		getModel: harness.getModel,
		run,
		releaseTool,
		releaseSummary,
	};
}

describe("background compaction", () => {
	it("prepares after an ordinary reply but only applies the summary once the conversation grows", async () => {
		const harness = await createHarness({ models, settings: { compaction } });
		const { session, sessionManager, eventsOfType } = harness;
		onTestFinished(harness.cleanup);
		harness.setResponses([
			fauxAssistantMessage("old answer"),
			fauxAssistantMessage("current answer"),
			fauxAssistantMessage("cached summary"),
			fauxAssistantMessage("answer after more input"),
		]);
		await session.prompt(old);
		expect(harness.faux.state.callCount).toBe(1);
		await session.prompt(recent);
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(3));
		expect(session.getLastAssistantText()).toBe("current answer");
		expect(eventsOfType("compaction_start")).toHaveLength(0);
		const followUp = "d".repeat(26000);
		await session.prompt(followUp);
		expect(harness.faux.state.callCount).toBe(4);
		const checkpoints = sessionManager.getBranch().filter((entry) => entry.type === "compaction");
		expect(checkpoints).toHaveLength(1);
		expect(checkpoints[0].summary).toContain("cached summary");
		expect(session.messages.filter((m) => m.role === "user").map(getMessageText)).toEqual([recent, followUp]);
		expect(session.getLastAssistantText()).toBe("answer after more input");
	});

	it.each(["ready", "in flight"])(
		"reuses one %s summary at the threshold and preserves the original cut",
		async (state) => {
			const turn = await startToolTurn();
			const { session, summaries, releaseSummary, releaseTool, eventsOfType, checkpoints, run } = turn;
			expect(session.isCompacting).toBe(false);
			expect(eventsOfType("compaction_start")).toHaveLength(0);
			expect(JSON.stringify(summaries[0].context.messages)).toContain("old task");
			expect(JSON.stringify(summaries[0].context.messages)).not.toContain("current task");
			await session.steer("new direction");

			if (state === "ready") {
				const before = session.getSessionStats().tokens.total;
				releaseSummary.resolve(fauxAssistantMessage("cached summary"));
				await vi.waitFor(() => expect(session.getSessionStats().tokens.total).toBeGreaterThan(before));
				expect(checkpoints()).toHaveLength(0);
				expect(eventsOfType("compaction_start")).toHaveLength(0);
				releaseTool.resolve();
			} else {
				releaseTool.resolve();
				await vi.waitFor(() => expect(eventsOfType("compaction_start")).toHaveLength(1));
				expect(turn.continuations).toHaveLength(0);
				releaseSummary.resolve(fauxAssistantMessage("cached summary"));
			}
			await run;

			expect(summaries).toHaveLength(1);
			expect(eventsOfType("compaction_start")).toEqual([{ type: "compaction_start", reason: "threshold" }]);
			expect(checkpoints()).toHaveLength(1);
			expect(checkpoints()[0].details).toMatchObject({ precomputed: true });
			expect(checkpoints()[0].tokensBefore).toBeGreaterThan(40000);
			expect(turn.after).toEqual([eventsOfType("compaction_end")[0].result?.estimatedTokensAfter]);
			expect(turn.after[0]).toBeGreaterThan(0);
			const phases = turn.updates.map((update) => update.phase);
			expect(phases.filter((phase) => phase !== "usage")).toEqual(
				state === "ready"
					? ["start", "request", "ready", "take", "end"]
					: ["start", "request", "take", "ready", "end"],
			);
			expect(turn.updates.find((update) => update.phase === "usage")?.totalTokens).toBeGreaterThan(0);
			expect(turn.updates.at(-1)?.reason).toBe("selected");
			expect(turn.continuations).toHaveLength(1);
			const messages = turn.continuations[0].messages.filter((message) => message.role !== "system");
			expect(messages.map((message) => message.role)).toEqual(["user", "user", "assistant", "toolResult", "user"]);
			expect(getMessageText(messages[0])).toContain("cached summary");
			expect(getMessageText(messages[1])).toBe(recent);
			expect(messages[2]).toMatchObject({ content: [{ type: "toolCall", id: "read-1" }] });
			expect(messages[3]).toMatchObject({ toolCallId: "read-1" });
			expect(getMessageText(messages[3])).toBe(largeResult);
			expect(getMessageText(messages[4])).toBe("new direction");
			expect(session.getLastAssistantText()).toBe("finished");
			turn.checkUsage();
		},
	);

	it("isolates failing observers from the summary and usage accounting", async () => {
		const turn = await startToolTurn({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", () => undefined);
					pi.on("session_compaction_precompute", (event) => {
						event.observe?.(() => {
							throw new Error("observer failure");
						});
						return true;
					});
				},
			],
		});
		turn.releaseSummary.resolve(fauxAssistantMessage("usable"));
		turn.releaseTool.resolve();
		await turn.run;
		expect(turn.checkpoints()[0].summary).toContain("usable");
		turn.checkUsage();
	});

	it("allows another tool call and settles the run without waiting or starting another summary", async () => {
		const turn = await startToolTurn({ result: "small", secondTool: true });
		turn.releaseTool.resolve();
		await turn.run;
		await turn.session.waitForIdle();
		expect(turn.session.getLastAssistantText()).toBe("finished");
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.session.getSessionStats().toolCalls).toBe(2);
		expect(turn.summaries).toHaveLength(1);
		expect(turn.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("does not advance a closed session when a provider completes after disposal", async () => {
		const turn = await startToolTurn({ result: "small" });
		turn.releaseTool.resolve();
		await turn.run;
		turn.session.dispose();
		const leaf = turn.sessionManager.getLeafId();
		expect(turn.summaries[0].signal?.aborted).toBe(true);
		turn.releaseSummary.resolve(fauxAssistantMessage("late summary"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(turn.sessionManager.getLeafId()).toBe(leaf);
	});

	it("keeps user-specified compaction instructions separate from a speculative summary", async () => {
		const turn = await startToolTurn({ result: "small" });
		turn.releaseSummary.resolve(fauxAssistantMessage("cached summary"));
		turn.releaseTool.resolve();
		await turn.run;
		const manual = await turn.session.compact("focus on imports");
		expect(manual.summary).toContain("fresh summary");
		expect(JSON.stringify(turn.summaries.slice(1))).toContain("focus on imports");
		expect(turn.checkpoints()).toHaveLength(1);
		turn.checkUsage();
	});

	it("honors disabled automatic compaction even during a tool turn", async () => {
		const turn = await startToolTurn({ enabled: false });
		turn.releaseTool.resolve();
		turn.releaseSummary.resolve(fauxAssistantMessage("unwanted"));
		await turn.run;
		expect(turn.summaries).toHaveLength(0);
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.session.getLastAssistantText()).toBe("finished");
	});

	it("stops precomputing immediately when automatic compaction is turned off", async () => {
		const turn = await startToolTurn();
		turn.session.setAutoCompactionEnabled(false);
		expect(turn.summaries[0].signal?.aborted).toBe(true);
		turn.releaseSummary.resolve(fauxAssistantMessage("obsolete"));
		turn.releaseTool.resolve();
		await turn.run;
		expect(turn.summaries).toHaveLength(1);
		expect(turn.eventsOfType("compaction_start")).toHaveLength(0);
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.session.getLastAssistantText()).toBe("finished");
	});

	it.each(["disable", "model", "edit"])(
		"does not reuse a stale threshold plan after %s during the wait",
		async (action) => {
			const turn = await startToolTurn();
			turn.releaseTool.resolve();
			await vi.waitFor(() => expect(turn.eventsOfType("compaction_start")).toHaveLength(1));
			if (action === "disable") {
				turn.session.setAutoCompactionEnabled(false);
			} else if (action === "model") {
				await turn.session.setModel(turn.getModel("faux-2")!);
			} else {
				const entry = turn.sessionManager
					.getBranch()
					.find((e) => e.type === "message" && e.message.role === "user");
				if (!entry) throw new Error("missing history");
				turn.sessionManager.appendContextEdit(entry.id, { content: "changed while waiting" });
			}
			turn.releaseSummary.resolve(fauxAssistantMessage("obsolete"));
			await turn.run;
			expect(turn.eventsOfType("compaction_end")[0].aborted).toBe(true);
			// The new model has the same small window. Its next response must
			// trigger a fresh checkpoint, without sending another old-model request.
			if (action === "model") {
				expect(turn.summaryModels.filter((model) => model === "faux-1")).toHaveLength(1);
				expect(turn.summaryModels.slice(1)).toContain("faux-2");
				expect(turn.checkpoints()).toHaveLength(1);
				expect(turn.checkpoints()[0].summary).toContain("fresh summary");
			} else {
				expect(turn.summaryModels).toEqual(["faux-1"]);
				expect(turn.checkpoints()).toHaveLength(0);
			}
		},
	);

	it.each(["model", "branch"])("invalidates a pending summary when switching %s", async (target) => {
		const turn = await startToolTurn({ result: "small" });
		turn.releaseTool.resolve();
		await turn.run;
		if (target === "model") {
			await turn.session.setModel(turn.getModel("faux-2")!);
		} else {
			const entry = turn.sessionManager
				.getBranch()
				.find((e) => e.type === "message" && e.message.role === "assistant");
			if (!entry) throw new Error("missing first assistant");
			await turn.session.navigateTree(entry.id);
		}
		expect(turn.summaries[0].signal?.aborted).toBe(true);
		turn.releaseSummary.resolve(fauxAssistantMessage("obsolete"));
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.session.getLastAssistantText()).toBe(target === "model" ? "finished" : "old answer");
		expect(turn.updates.at(-1)).toEqual({ phase: "end", reason: target });
	});

	it("does not let one extension opt in on behalf of a different compaction hook", async () => {
		const veto = vi.fn(() => ({ cancel: true }));
		const turn = await startToolTurn({
			expectPrecompute: false,
			extensionFactories: [
				(pi) => {
					pi.on("session_compaction_precompute", () => true);
					pi.on("session_before_compact", () => undefined);
				},
				(pi) => {
					pi.on("session_before_compact", veto);
				},
			],
		});
		turn.releaseSummary.resolve(fauxAssistantMessage("unwanted"));
		turn.releaseTool.resolve();
		await turn.run;
		expect(veto).toHaveBeenCalled();
		expect(turn.summaries).toHaveLength(0);
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.session.getLastAssistantText()).toBe("finished");
	});

	it.each(["cancel", "replace"])("lets a threshold hook %s without triggering it speculatively", async (choice) => {
		const hook = vi.fn();
		const turn = await startToolTurn({
			extensionFactories: [
				(pi) => {
					pi.on("session_compaction_precompute", () => true);
					pi.on("session_before_compact", ({ reason, preparation }) => {
						hook(reason);
						if (choice === "cancel") return { cancel: true };
						return {
							compaction: {
								summary: "extension summary",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		expect(hook).not.toHaveBeenCalled();
		const before = turn.session.getSessionStats().tokens.total;
		turn.releaseSummary.resolve(fauxAssistantMessage("unused"));
		await vi.waitFor(() => expect(turn.session.getSessionStats().tokens.total).toBeGreaterThan(before));
		turn.releaseTool.resolve();
		await turn.run;
		expect(hook).toHaveBeenCalledWith("threshold");
		expect(turn.updates.at(-1)?.reason).toBe(choice === "cancel" ? "cancelled" : "extension");
		expect(turn.checkpoints().map((entry) => entry.summary)).toEqual(
			choice === "cancel" ? [] : ["extension summary"],
		);
		expect(turn.session.getLastAssistantText()).toBe("finished");
		turn.checkUsage();
	});

	it.each(["error", "edit", "oversized tail"])(
		"falls back to fresh compaction after a background %s",
		async (reason) => {
			const turn = await startToolTurn({ result: reason === "oversized tail" ? "d".repeat(148000) : largeResult });
			if (reason === "edit") {
				const entry = turn.sessionManager
					.getBranch()
					.find((e) => e.type === "message" && e.message.role === "user");
				if (!entry) throw new Error("missing history");
				turn.sessionManager.appendContextEdit(entry.id, { content: old.replace("old task", "new task") });
				turn.releaseSummary.resolve(fauxAssistantMessage("obsolete"));
			} else if (reason === "error") {
				turn.releaseSummary.resolve(
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary error" }),
				);
			} else {
				turn.releaseSummary.resolve(fauxAssistantMessage("obsolete"));
			}
			turn.releaseTool.resolve();
			await turn.run;
			expect(turn.checkpoints()).toHaveLength(1);
			expect(turn.checkpoints()[0].summary).toContain("fresh summary");
			expect(turn.checkpoints()[0].summary).not.toContain("obsolete");
			// The retained tail can immediately enter the band for the next candidate.
			expect(turn.updates.filter((update) => update.phase === "end")).toEqual([
				{ phase: "end", reason: reason === "edit" ? "stale" : reason === "error" ? "error" : "oversized" },
			]);
			if (reason === "oversized tail") expect(turn.updates.filter((u) => u.phase === "start")).toHaveLength(2);
			if (reason === "edit") expect(JSON.stringify(turn.summaries.slice(1))).toContain("new task");
			expect(turn.eventsOfType("compaction_end")).toHaveLength(1);
			expect(turn.session.getLastAssistantText()).toBe("finished");
			turn.checkUsage();
		},
	);

	it("cancels background work when the user aborts and ignores a late result", async () => {
		const turn = await startToolTurn();
		const abort = turn.session.abort();
		turn.releaseTool.resolve();
		await abort;
		expect(turn.summaries[0].signal?.aborted).toBe(true);
		turn.releaseSummary.resolve(fauxAssistantMessage("late summary"));
		await turn.run;
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("stops waiting for a slow provider when aborted during the threshold handoff", async () => {
		const turn = await startToolTurn();
		turn.releaseTool.resolve();
		await vi.waitFor(() => expect(turn.eventsOfType("compaction_start")).toHaveLength(1));
		const abort = turn.session.abort();
		// The provider deliberately withholds its response even after receiving the abort.
		await vi.waitFor(() => expect(turn.session.isIdle).toBe(true));
		await abort;
		expect(turn.summaries[0].signal?.aborted).toBe(true);
		turn.releaseSummary.resolve(fauxAssistantMessage("late summary"));
		await turn.run;
		expect(turn.summaries).toHaveLength(1);
		expect(turn.checkpoints()).toHaveLength(0);
		expect(turn.eventsOfType("compaction_end")).toMatchObject([{ aborted: true, reason: "threshold" }]);
	});
});
