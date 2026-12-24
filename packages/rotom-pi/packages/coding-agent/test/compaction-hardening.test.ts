import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	capCompactionSummary,
	type CompactionPreparation,
	compact,
	MAX_COMPACTION_SUMMARY_CHARS,
	prepareCompaction,
} from "../src/core/compaction/index.ts";
import { createFileOps, MAX_READ_FILES } from "../src/core/compaction/utils.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/core/compaction/index.ts";

const { completeSimpleMock } = vi.hoisted(() => ({ completeSimpleMock: vi.fn() }));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
	return { ...actual, completeSimple: completeSimpleMock };
});

function createModel(): Model<"anthropic-messages"> {
	return {
		id: "summary-model",
		name: "Summary Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 8192,
	};
}

function summaryResponse(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "summary-model",
		usage: {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const messages: AgentMessage[] = [{ role: "user", content: "Continue the work.", timestamp: Date.now() }];

function preparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "entry-keep",
		messagesToSummarize: messages,
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 100,
		fileOps: createFileOps(),
		settings: DEFAULT_COMPACTION_SETTINGS,
		...overrides,
	};
}

describe("compaction hardening", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
	});

	it("caps a growing summary and trims stale middle narrative", async () => {
		const hugeMiddle = Array.from({ length: 400 }, (_, i) => `- historical narrative line ${i}: ${"x".repeat(80)}`).join("\n");
		completeSimpleMock.mockResolvedValue(
			summaryResponse(
				`## Goal\nShip the optimization safely.\n\n## Progress\n### Done\n${hugeMiddle}\n\n## Next Steps\n1. Run final verification.\n\n## Critical Context\nKeep exit codes exact.`,
			),
		);
		const fileOps = createFileOps();
		fileOps.edited.add("src/core/hardened.ts");
		const result = await compact(preparation({ fileOps }), createModel(), undefined);
		expect(result.summary.length).toBeLessThanOrEqual(MAX_COMPACTION_SUMMARY_CHARS);
		expect(result.summary).toContain("## Goal");
		expect(result.summary).toContain("Ship the optimization safely.");
		expect(result.summary).toContain("## Next Steps");
		expect(result.summary).toContain("Run final verification.");
		expect(result.summary).toMatch(/older narrative (omitted|trimmed)/);
		expect(result.summary.indexOf("src/core/hardened.ts")).toBeGreaterThan(0);
	});

	it("caps readFiles to a recent bounded tail while preserving every modified file", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nBound files\n\n## Next Steps\n1. Continue."));
		const fileOps = createFileOps();
		for (let index = 1; index <= 60; index++) fileOps.read.add(`src/read-${String(index).padStart(2, "0")}.ts`);
		fileOps.edited.add("src/modified-a.ts");
		fileOps.written.add("src/modified-b.ts");
		const result = await compact(preparation({ fileOps }), createModel(), undefined);
		const details = result.details as { readFiles: string[]; modifiedFiles: string[] };
		expect(details.readFiles).toHaveLength(MAX_READ_FILES);
		expect(details.readFiles).toEqual(
			Array.from({ length: MAX_READ_FILES }, (_, i) => `src/read-${String(i + 21).padStart(2, "0")}.ts`).sort(),
		);
		expect(details.readFiles).not.toContain("src/read-01.ts");
		expect(details.modifiedFiles).toEqual(["src/modified-a.ts", "src/modified-b.ts"]);
		expect(result.summary.match(/<read-files>/g)).toHaveLength(1);
		expect(result.summary).toContain("src/modified-b.ts");
	});

	it("caps carried readFiles when preparing from a previous compaction", () => {
		const manager = SessionManager.inMemory();
		const previousReads = Array.from({ length: 328 }, (_, i) => `src/file-${String(i).padStart(3, "0")}.ts`);
		const u1 = manager.appendMessage({ role: "user", content: "old task", timestamp: 1 } as never);
		const u2 = manager.appendMessage({ role: "user", content: `kept ${"detail ".repeat(60)}`, timestamp: 2 } as never);
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `kept answer ${"detail ".repeat(60)}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "summary-model",
			usage: {
				input: 5000,
				output: 1000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 6000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 3,
		} as never);
		expect(u1).toBeTruthy();
		manager.appendCompaction("Previous summary", u2, 5000, {
			readFiles: previousReads,
			modifiedFiles: ["src/keep-modified.ts"],
		});
		manager.appendMessage({ role: "user", content: `new ${"turn ".repeat(60)}`, timestamp: 4 } as never);
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `new answer ${"turn ".repeat(60)}` }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "summary-model",
			usage: {
				input: 8000,
				output: 2000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 5,
		} as never);
		const entries = manager.getBranch();

		const prep = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 10 });
		expect(prep).toBeDefined();
		expect(prep!.fileOps.read.size).toBe(MAX_READ_FILES);
		expect([...prep!.fileOps.read]).toContain("src/file-327.ts");
		expect([...prep!.fileOps.read]).not.toContain("src/file-000.ts");
		expect(prep!.fileOps.edited.has("src/keep-modified.ts")).toBe(true);
		expect(prep!.compactionCount).toBe(2);
	});

	it("instructs Contract Anchors and fills a compact fallback when the model omits them", async () => {
		completeSimpleMock.mockResolvedValue(
			summaryResponse(
				"## Goal\nKeep continuity\n\n## Constraints & Preferences\n- Do not lose exit codes\n\n## Next Steps\n1. Run check\n\n## Critical Context\nnone",
			),
		);
		const fileOps = createFileOps();
		fileOps.edited.add("src/modified.ts");
		const result = await compact(preparation({ fileOps }), createModel(), undefined);
		const prompt = JSON.stringify(completeSimpleMock.mock.calls[0]?.[1]);
		expect(prompt).toContain("## Contract Anchors");
		expect(prompt).toContain("Active Constraints");
		expect(prompt).toContain("Current Blocker / Next Action");
		expect(result.summary.match(/^## Contract Anchors$/gm)).toHaveLength(1);
		expect(result.summary).toContain("- Goal: Keep continuity");
		expect(result.summary).toContain("- Active Constraints: - Do not lose exit codes");
		expect(result.summary).toContain("- Modified Files: src/modified.ts");
		expect(result.summary).toContain("- Current Blocker / Next Action: 1. Run check");
	});

	it("keeps a model-provided Contract Anchors section without duplicating it", async () => {
		const body =
			"## Contract Anchors\n- Goal: Model goal\n- Active Constraints: none\n- Modified Files: src/a.ts\n- Current Blocker / Next Action: run tests\n\n## Goal\nModel goal\n\n## Next Steps\n1. run tests";
		completeSimpleMock.mockResolvedValue(summaryResponse(body));
		const result = await compact(preparation(), createModel(), undefined);
		expect(result.summary.match(/^## Contract Anchors$/gm)).toHaveLength(1);
		expect(result.summary).toContain("- Goal: Model goal");
	});

	it.each([
		{ name: "fifth compaction", overrides: { compactionCount: 5, compactionIntervals: [30, 30, 30, 30, 30] }, expected: true },
		{ name: "collapsed interval", overrides: { compactionCount: 3, compactionIntervals: [100, 50] }, expected: true },
		{ name: "healthy early interval", overrides: { compactionCount: 3, compactionIntervals: [100, 90] }, expected: false },
		{ name: "early collapse at second compaction", overrides: { compactionCount: 2, compactionIntervals: [100, 0] }, expected: false },
		{ name: "autonomous goal intervals without turn baseline", overrides: { compactionCount: 3, compactionIntervals: [100, 0, 0] }, expected: false },
		{ name: "unknown history", overrides: {}, expected: false },
	])("emits Session Handoff Advisory for $name", async ({ overrides, expected }) => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nWork\n\n## Next Steps\n1. Continue."));
		const result = await compact(preparation(overrides), createModel(), undefined);
		if (expected) {
			expect(result.summary).toContain("## Session Handoff Advisory");
			expect(result.summary).toContain("fresh session");
		} else {
			expect(result.summary).not.toContain("## Session Handoff Advisory");
		}
	});

	it("rebuilds Contract Anchors when capping removes a model-provided anchors section", async () => {
		const huge1 = `## Progress\n${"a".repeat(20000)}`;
		const huge2 = `## Decisions\n${"b".repeat(20000)}`;
		const body = [
			"## Goal\nKeep anchors after capping",
			huge1,
			"## Contract Anchors\n- Goal: stale middle anchors",
			huge2,
			"## Next Steps\n1. Continue",
		].join("\n\n");
		completeSimpleMock.mockResolvedValue(summaryResponse(body));
		const result = await compact(preparation(), createModel(), undefined);
		expect(result.summary.length).toBeLessThanOrEqual(MAX_COMPACTION_SUMMARY_CHARS);
		expect(result.summary.match(/^## Contract Anchors$/gm)).toHaveLength(1);
		expect(result.summary).toContain("## Contract Anchors");
	});

	it("reports the actually trimmed character count in the head/tail marker", () => {
		const text = "x".repeat(1000);
		const capped = capCompactionSummary(text, 300);
		const marker = capped.match(/\n\n\[\.\.\. (\d+) characters of older narrative trimmed to keep checkpoint bounded \.\.\.\]\n\n/u);
		expect(marker).not.toBeNull();
		const kept = capped.slice(0, marker!.index) + capped.slice(marker!.index! + marker![0].length);
		expect(Number(marker![1])).toBe(text.length - kept.length);
		expect(Number(marker![1])).toBeLessThan(text.length);
	});

	it("keeps the file-list suffix last so the next compaction still carries file evidence", async () => {
		completeSimpleMock.mockResolvedValue(summaryResponse("## Goal\nCarry\n\n## Next Steps\n1. Carry."));
		const fileOps = createFileOps();
		fileOps.read.add("src/carried.ts");
		fileOps.edited.add("src/changed.ts");
		const result = await compact(preparation({ fileOps, compactionCount: 5 }), createModel(), undefined);
		expect(result.summary).toContain("## Session Handoff Advisory");
		expect(result.summary.endsWith("</modified-files>")).toBe(true);
		expect(result.details).toEqual({ readFiles: ["src/carried.ts"], modifiedFiles: ["src/changed.ts"] });
	});
});
