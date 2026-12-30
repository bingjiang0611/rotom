import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionBeforeCompactEvent, SessionCompactEvent } from "../../src/core/extensions/index.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

function seedHistory(harness: Harness, totalTokens = 650, messageSize = 400): string {
	const model = harness.session.model!;
	let recentUserId = "";
	for (const label of ["old", "recent"]) {
		recentUserId = harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: label.padEnd(messageSize, "x") }],
			timestamp: Date.now() - 2000,
		});
		const assistant = fauxAssistantMessage(label.padEnd(messageSize, "y"), { timestamp: Date.now() - 1000 });
		harness.sessionManager.appendMessage({
			...assistant,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...assistant.usage, input: totalTokens, totalTokens },
		});
	}
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
	return recentUserId;
}

// Regression coverage for #8133.
describe("AgentSession compaction model overrides", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it.each(["manual", "pre-prompt", "post-run", "overflow"] as const)(
		"uses model token settings for %s compaction and extension preparation",
		async (path) => {
			const preparations: SessionBeforeCompactEvent[] = [];
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 4000 }],
				tools: [],
				settings: {
					compaction: {
						enabled: path !== "manual",
						reserveTokens: 10,
						keepRecentTokens: 20000,
						modelOverrides: { "faux/faux-1": { reserveTokens: 2000, keepRecentTokens: 150 } },
					},
				},
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							preparations.push(event);
							return {
								compaction: {
									summary: "compacted history",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			const recentUserId = seedHistory(harness, path === "pre-prompt" ? 2500 : 650);

			if (path === "manual") {
				await harness.session.compact();
			} else {
				harness.setResponses(
					path === "overflow"
						? [
								fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
								fauxAssistantMessage("recovered"),
							]
						: [fauxAssistantMessage(path === "post-run" ? "z".repeat(8000) : "done")],
				);
				await harness.session.prompt("continue");
			}

			expect(preparations).toHaveLength(1);
			expect(preparations[0]?.preparation.settings).toEqual({
				enabled: path !== "manual",
				reserveTokens: 2000,
				keepRecentTokens: 150,
			});
			expect(preparations[0]?.reason).toBe(
				path === "manual" ? "manual" : path === "overflow" ? "overflow" : "threshold",
			);
			if (path === "manual" || path === "pre-prompt") {
				expect(preparations[0]?.preparation.firstKeptEntryId).toBe(recentUserId);
			}
			expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({
				aborted: false,
				willRetry: path === "overflow",
				result: { summary: "compacted history" },
			});
			expect(harness.getPendingResponseCount()).toBe(0);
		},
	);

	it.each([
		["inherits the session level", undefined, "high"],
		["uses compaction.thinkingLevel", "low", "low"],
	] as const)("built-in compaction %s and reports summary timing", async (_name, compactionLevel, expected) => {
		const compactEvents: SessionCompactEvent[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 4000, reasoning: true }],
			tools: [],
			settings: {
				compaction: { reserveTokens: 2000, keepRecentTokens: 150, thinkingLevel: compactionLevel },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_compact", (event) => {
						compactEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.setThinkingLevel("high");
		seedHistory(harness);
		const levels: Array<string | undefined> = [];
		harness.setResponses([
			(_context, options) => {
				levels.push(options?.reasoning);
				return fauxAssistantMessage("built-in summary");
			},
		]);
		await harness.session.compact();
		expect(levels).toEqual([expected]);
		expect(harness.session.thinkingLevel).toBe("high");
		expect(compactEvents).toHaveLength(1);
		expect(compactEvents[0]?.summaryCalls).toEqual([
			expect.objectContaining({ kind: "history", attempts: 1, durationMs: expect.any(Number) }),
		]);
	});

	it("rejects an invalid compaction.thinkingLevel", () => {
		const settings = SettingsManager.inMemory({ compaction: { thinkingLevel: "fast" as never } });
		expect(() => settings.getCompactionThinkingLevel()).toThrow("Invalid compaction.thinkingLevel setting: fast");
	});

	it("uses the newly selected model without changing ordinary settings", async () => {
		const harness = await createHarness({
			models: [
				{ id: "small", contextWindow: 4000 },
				{ id: "big", contextWindow: 10000 },
			],
			tools: [],
			settings: {
				compaction: {
					reserveTokens: 10,
					modelOverrides: { "faux/big": { reserveTokens: 8000, keepRecentTokens: 150 } },
				},
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "big model summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		seedHistory(harness, 2500);
		harness.setResponses([fauxAssistantMessage("small response"), fauxAssistantMessage("big response")]);
		await harness.session.prompt("continue on small");
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		// The new model re-estimates the retained text. Only its override puts the
		// projection over the threshold, even though the previous receipt was small.
		seedHistory(harness, 650, 2000);
		await harness.session.setModel(harness.getModel("big")!);
		expect(harness.session.getContextUsage()?.tokens).toBeGreaterThan(2000);
		expect(harness.session.getContextUsage()?.tokens).toBeLessThan(3990);
		await harness.session.prompt("continue on big");
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")[0]?.result?.summary).toBe("big model summary");
		expect(harness.settingsManager.getCompactionReserveTokens()).toBe(10);
		await harness.session.setModel(harness.getModel("small")!);
		expect(harness.settingsManager.getCompactionReserveTokens(harness.session.model)).toBe(10);
	});

	it("uses the physical model's reserve when the routed answer crosses its threshold", async () => {
		const harness = await createHarness({
			models: [{ id: "physical", contextWindow: 20_000, maxTokens: 4_000 }],
			tools: [],
			settings: {
				compaction: {
					reserveTokens: 2_000,
					keepRecentTokens: 1,
					modelOverrides: { "faux/physical": { reserveTokens: 12_000 } },
				},
			},
			extensionFactories: [
				(pi) => {
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						route: (_request, ctx) => ({
							model: ctx.modelRegistry.find("faux", "physical")!,
							thinkingLevel: "off",
						}),
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.setModel(harness.session.modelRuntime.getModel("router", "auto")!);
		// The 5.5k-token prompt fits. A 3k-token answer crosses only the route's 8k threshold.
		harness.setResponses([fauxAssistantMessage("y".repeat(12_000)), fauxAssistantMessage("routed checkpoint")]);
		await harness.session.prompt("x".repeat(22_000));
		const events = harness.eventsOfType("compaction_end");
		expect(events).toHaveLength(1);
		expect(events[0].reason).toBe("threshold");
		expect(events[0].result?.summary).toContain("routed checkpoint");
		expect(harness.session.model?.id).toBe("auto");
	});

	it("captures model identity before awaiting summarization auth", async () => {
		const harness = await createHarness({
			models: [{ id: "first" }, { id: "second" }],
			settings: {
				compaction: {
					modelOverrides: {
						"faux/first": { reserveTokens: 2000, keepRecentTokens: 150 },
						"faux/second": { reserveTokens: 4000, keepRecentTokens: 20000 },
					},
				},
			},
		});
		harnesses.push(harness);
		seedHistory(harness);
		const getAuth = harness.session.modelRuntime.getAuth.bind(harness.session.modelRuntime);
		vi.spyOn(harness.session.modelRuntime, "getAuth").mockImplementation(async (model, ...args) => {
			harness.session.agent.state.model = harness.getModel("second")!;
			return getAuth(model, ...args);
		});
		const requests: string[] = [];
		harness.setResponses([
			(_context, _options, _state, model) => {
				requests.push(model.id);
				return fauxAssistantMessage("summary");
			},
		]);
		await harness.session.compact();
		expect(requests).toEqual(["first"]);
	});
});
