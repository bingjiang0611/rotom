import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { prepareHandoff, projectHandoff } from "../src/core/compaction/handoff.ts";
import {
	type CompactionPreparation,
	capCompactionSummary,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
	generateSummary,
	MAX_COMPACTION_SUMMARY_CHARS as limit,
	prepareCompaction,
} from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness, getUserTexts } from "./suite/harness.ts";

const model = fauxProvider().getModel();
const request = { role: "user", content: "Resume the task.", timestamp: 1 } as const;

function respond(history: string, prefix?: string): StreamFn {
	return (_model, context) => {
		const stream = createAssistantMessageEventStream();
		const isTurn = JSON.stringify(context.messages).includes("Current task 278");
		stream.end(fauxAssistantMessage(isTurn ? (prefix ?? history) : history));
		return stream;
	};
}

async function checkpoint(history: string, prefix?: string, options: Partial<CompactionPreparation> = {}) {
	const result = await compact(
		{
			firstKeptEntryId: "tail",
			messagesToSummarize: [request],
			turnPrefixMessages: prefix === undefined ? [] : [{ ...request, content: "Current task 278" }],
			isSplitTurn: prefix !== undefined,
			tokensBefore: 5000,
			fileOps: createFileOps(),
			settings: DEFAULT_COMPACTION_SETTINGS,
			...options,
		},
		model,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		respond(history, prefix),
	);
	return result.summary;
}

describe("bounded handoff", () => {
	it.each([true, false])(
		"keeps a full required goal and marks missing excerpts when no complete line fits (lookup %s)",
		async (canRecall) => {
			const s = SessionManager.inMemory();
			const latest = s.appendMessage({ ...request, content: "Stop writes.".padEnd(271, "a") });
			s.appendMessage({ ...request, content: "Status?" });
			const plan = prepareCompaction(
				s.getBranch(),
				{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
				{ canRecall },
			)!;
			const goal = `## Goal\n${"g".repeat(15900)}`;
			const summary = await checkpoint(goal, undefined, plan);
			expect(summary.length).toBeLessThanOrEqual(limit);
			expect(summary).toContain(goal);
			expect(summary).toMatch(/user.*omitted/i);
			expect(summary).not.toContain("Stop writes.");
			expect(summary.includes(`@${latest}`)).toBe(canRecall);
		},
	);

	it.each([false, true])(
		"retains a short later revocation when the entire quotation block cannot fit (lookup %s)",
		async (canRecall) => {
			const s = SessionManager.inMemory();
			s.appendMessage({ role: "user", content: `Send funds. ${"z".repeat(1150)}`, timestamp: 1 });
			const other = s.appendMessage(fauxAssistantMessage("status"));
			const latest = s.appendMessage({ role: "user", content: "Stop all writes.", timestamp: 2 });
			const tail = s.appendMessage({ role: "user", content: "Progress?", timestamp: 3 });
			const plan = prepareCompaction(
				s.getBranch(),
				{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
				{ canRecall },
			)!;
			const result = await compact(
				{ ...plan, summaryTokensAvailable: 120 },
				model,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				respond("## Goal\nReview [[S3]]."),
			);
			expect(result.summary.length).toBeLessThanOrEqual(480);
			expect(result.summary).toContain("Stop all writes.");
			expect(result.summary).not.toContain("Send funds.");
			expect(result.summary).toMatch(/omitted/iu);
			expect(result.summary.includes(`@${latest}`)).toBe(canRecall);
			s.appendCompaction(result.summary, tail, result.tokensBefore, result.details);
			s.appendContextEdit(other, null);
			const restored = projectHandoff(s.buildSessionProjection(), s.getBranch(), canRecall);
			const first = restored.messages[0];
			if (first.role !== "compactionSummary") throw new Error("missing checkpoint");
			expect(first.summary).toContain("Stop all writes.");
			expect(first.summary).not.toContain("Send funds.");
			expect(first.summary.length).toBeLessThanOrEqual(480);
		},
	);

	it("will not leave a split heading with no substantive current text", async () => {
		await expect(
			checkpoint("## Goal\nSend the file.", `## Progress So Far\n${"x".repeat(1400)} Cancel the transfer.`, {
				summaryTokensAvailable: 230,
			}),
		).rejects.toThrow(/budget|split/u);
	});

	it("can drop completed work in under 600 characters without cutting a mandatory section", async () => {
		const summary = await checkpoint(
			`## Goal\nVerify payment.\n## Constraints\nDo not send.\n## Progress\n### Done\n${"A".repeat(1000)}`,
			undefined,
			{ summaryTokensAvailable: 149 },
		);
		expect(summary).toContain("Verify payment.");
		expect(summary).toContain("Do not send.");
		expect(summary.length).toBeLessThanOrEqual(596);
	});

	it("never clips a citation into a different user address in a synthesized anchor", async () => {
		const s = SessionManager.inMemory();
		const id = s.appendMessage(request);
		const projection = s.buildSessionProjection();
		const summary = await checkpoint(`## Goal\n${"a".repeat(232)} [[S1]]`, undefined, {
			handoff: prepareHandoff(s.getBranch(), projection.entries),
			canRecall: true,
			messagesToSummarize: projection.messages,
		});
		expect(summary).toContain(`@${id}`);
		expect(summary).not.toMatch(/@[a-f0-9]{1,7}…/iu);
	});

	it("rejects an unstructured instruction when only a few characters would fit", async () => {
		const note = "Write only after confirmation.";
		await expect(checkpoint(note, undefined, { summaryTokensAvailable: 2 })).rejects.toThrow(/budget/u);
		expect(await checkpoint(note, undefined, { summaryTokensAvailable: 8 })).toBe(note);
	});

	it.each([-1, 0, 1])("keeps active siblings of Done at the body limit + %i", async (delta) => {
		const start =
			"## Contract Anchors\n- Goal: export\n- Active Constraints: no deploy\n- Modified Files: none\n- Current Blocker / Next Action: check\n\n## Goal\nexport\n\n## Constraints & Preferences\n- 禁止发布\n\n## Progress\n### Done\n- ";
		const end =
			"\n### In Progress\n- [ ] continue job 381\n### Blocked\n- waiting for 🔐 grant 412\n\n## Key Decisions\n- avoid retries\n\n## Next Steps\n1. Check status.";
		const input = start.padEnd(limit + delta - end.length, "x") + end;
		const summary = await checkpoint(input);
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary).toContain("禁止发布");
		expect(summary).toContain("### In Progress\n- [ ] continue job 381");
		expect(summary).toContain("### Blocked\n- waiting for 🔐 grant 412");
		if (delta > 0) expect(summary).toMatch(/older narrative (omitted|trimmed)/u);
		else expect(summary).toContain("x".repeat(1000));
	});

	it("cuts oldest completed items first without losing the latest receipt or its continuation line", async () => {
		const items = Array.from(
			{ length: 80 },
			(_, i) => `- [x] verified run ${i}. ${"x".repeat(200)}\n  Exit ${i}.`,
		).join("\n");
		const summary = await checkpoint(
			`## Goal\nContinue\n## Progress\n### Done\n${items}\n### In Progress\nCheck status.`,
		);
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary).toContain("Check status.");
		expect(summary).not.toContain("verified run 0.");
		expect(summary).not.toContain("Exit 0.");
		expect(summary).toContain("verified run 79.");
		expect(summary).toContain("Exit 79.");
	});

	it("keeps the split request, including its middle, across a large history and turn preamble", async () => {
		const history = `## Goal\nValidate receipts.\n\n## Progress\n### Done\n${"x".repeat(10000)}`;
		const prefix =
			"## Original Request\nDo not retry batch 453.\n\n## Progress So Far\n" +
			"y".repeat(10000) +
			"\n\n## Context Needed to Continue\nWrite status of batch 472 is unknown.";
		const summary = await checkpoint(history, prefix);
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary).toContain("Validate receipts.");
		expect(summary).toContain("Do not retry batch 453.");
		expect(summary).toContain("Write status of batch 472 is unknown.");
	});

	it.each(["```", "~~~~"])("treats headings in %s code as data", async (fence) => {
		const example = [`${fence}md`, "## Contract Anchors", "- Goal: example only", fence].join("\n");
		const summary = await checkpoint(["## Goal", "Keep current task", "## Example", example].join("\n"));
		expect(summary).toContain(example);
		expect(summary).toContain("- Goal: Keep current task");
	});

	it("does not let a heading in an archived code sample consume a protected section", async () => {
		const example = ["```text", "### Blocked", "z".repeat(18000), "```"].join("\n");
		const summary = await checkpoint(
			["## Progress", "### Done", example, "### In Progress", "Check queue", "### Blocked", "Wait for CID-4"].join(
				"\n",
			),
		);
		expect(summary).toContain("### In Progress\nCheck queue");
		expect(summary).toContain("### Blocked\nWait for CID-4");
		expect(summary).not.toContain("z".repeat(500));
		expect(summary.match(/^```/gm)?.length ?? 0).toBe(0);
	});

	it("handles nested headings and CRLF inside constraints without mistaking them for old work", async () => {
		const input = [
			"## Goal",
			"Review",
			"## Progress",
			"### Done",
			"x".repeat(14000),
			"## Constraints & Preferences",
			"### Service B",
			"- Never post to production",
			"## Critical Context",
			"z".repeat(14000),
			"## Next Steps",
			"1. Verify status.",
		].join("\r\n");
		const summary = await checkpoint(input);
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary).toContain("Never post to production");
		expect(summary).toContain("Verify status.");
	});

	it("keeps the active blocker over old completed entries and the duplicate fallback when space is tight", async () => {
		const start = "## Goal\nReview\n\n## Progress\n### Blocked\n- external verification ";
		const text = `${start.padEnd(limit - 2, "b")}🔐`;
		const summary = await checkpoint(text, undefined, { compactionCount: 5 });
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary.includes(text)).toBe(true);
	});

	it("keeps a constraint present only in the anchors even under oversized optional evidence", async () => {
		const summary = await checkpoint(
			`## Contract Anchors\n- Active Constraints: No writes to ledger.\n\n## Critical Context\n${"x".repeat(19000)}`,
		);
		expect(summary).toContain("No writes to ledger.");
		expect(summary.length).toBeLessThanOrEqual(limit);
	});

	it("preserves the only body content when an opaque summary is long", async () => {
		const summary = await checkpoint(`## Summary\n\n## Done\nFIRST${"x".repeat(19000)}LAST`);
		expect(summary).toContain("FIRST");
		expect(summary).toContain("LAST");
		expect(summary.length).toBeLessThanOrEqual(limit);
	});

	it("makes room for exact corrections before optional narrative", async () => {
		const session = SessionManager.inMemory();
		const initial = session.appendMessage({ ...request, content: "不要重试写入。" });
		session.appendMessage({ ...request, content: "请只读核查。" });
		session.appendMessage({ ...request, content: "现在怎么样了？" });
		const plan = prepareCompaction(
			session.getBranch(),
			{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
			{ canRecall: true },
		)!;
		const summary = await checkpoint(`## Goal\nInspect\n## Critical Context\n${"x".repeat(20000)}`, undefined, plan);
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary).toContain(`@${initial}`);
		expect(summary).toContain("请只读核查。");
	});

	it("does not silently drop an over-budget mandatory constraint", async () => {
		const input = `## Goal\nReview\n\n## Constraints & Preferences\n- ${"🔐".repeat(limit / 2)}`;
		await expect(checkpoint(input)).rejects.toThrow(/budget|too long|too large|limit/i);
	});

	it("preserves required work when supplemental file paths would push it past the limit", async () => {
		const fileOps = createFileOps();
		for (let i = 0; i < 40; i++) fileOps.read.add(`src/${"f".repeat(100)}-${i}.ts`);
		const active = `Verify the pending operation ${"中".repeat(14500)} 🔐`;
		const summary = await checkpoint(`## Goal\nReview\n\n## Progress\n### In Progress\n${active}`, undefined, {
			fileOps,
		});
		expect(summary.length).toBeLessThanOrEqual(limit);
		expect(summary.includes(active)).toBe(true);
	});

	it("keeps unknown narrative bounded, Unicode-safe and honest about omitted content", () => {
		const input = `开头${"🧭".repeat(3000)}尾部`;
		for (let budget = 301; budget < 305; budget++) {
			const bounded = capCompactionSummary(input, budget);
			expect(bounded.length).toBeLessThanOrEqual(budget);
			expect(bounded).toMatch(/^开头[\s\S]*older narrative trimmed[\s\S]*尾部$/u);
			expect(Buffer.from(bounded).toString()).toBe(bounded);
		}
	});

	it("omits fabricated previous goals and never inherits a revoked directive into fresh anchors", async () => {
		const summary = await checkpoint("用户已撤回原任务，改为查看状态。", undefined, {
			previousSummary: "## Goal\nPublish package.\n## Constraints & Preferences\nAuto retry authorized.",
		});
		expect(summary).toContain("用户已撤回原任务");
		expect(summary).not.toContain("Publish package.");
		expect(summary).not.toContain("Auto retry authorized.");
	});

	it("never promotes the history's permission or next step over a split turn's revocation", async () => {
		const summary = await checkpoint(
			"## Contract Anchors\n- Goal: Deliver now\n- Active Constraints: User authorized sending\n- Modified Files: forged.ts\n- Current Blocker / Next Action: Send to client\n\n## Goal\nDeliver now\n## Constraints\nAllowed to send\n## Next Steps\nSend to client",
			"## Original Request\nCancelled. Do not send.\n\n## Progress So Far\nNo delivery.",
		);
		const split = summary.indexOf("**Turn Context (split turn):**");
		expect(split).toBeGreaterThan(0);
		expect(summary.slice(0, split)).toContain("User authorized sending");
		expect(summary.slice(split)).toContain("Cancelled. Do not send.");
		expect(summary.slice(split)).not.toMatch(/Deliver now|authorized sending|Allowed to send|Send to client/u);
		expect(summary).not.toContain("forged.ts");
	});

	it("groups duplicate anchors and fills an empty one from the current Goal", async () => {
		const summary = await checkpoint(
			[
				"## Contract Anchors",
				"",
				"## Goal",
				"Track return values",
				"## Contract Anchors",
				"- Active Constraints: only read",
				"## Next Steps",
				"1. Compare.",
			].join("\n"),
		);
		expect(summary.match(/^## Contract Anchors$/gm)).toHaveLength(1);
		expect(summary).toContain("- Goal: Track return values");
		expect(summary).toContain("- Active Constraints: only read");
	});

	it("does not let an empty model anchor contradict a concrete current constraint", async () => {
		const summary = await checkpoint(
			"## Contract Anchors\n- Active Constraints: (none)\n## Constraints & Preferences\n- Never write to the ledger.",
		);
		expect(summary).toContain("- Active Constraints: - Never write to the ledger.");
		expect(summary).not.toContain("- Active Constraints: (none)");
	});

	it("does not report unverified model-supplied writes as completed in anchors", async () => {
		const summary = await checkpoint(
			"## Contract Anchors\n- Goal: retry\n- Active Constraints: none\n- Modified Files: failed.ts\n- Current Blocker / Next Action: verify",
		);
		expect(summary).not.toContain("- Modified Files: failed.ts");
		expect(summary).toContain("retry");
	});
});

describe("checkpoint response validation", () => {
	it.each(["aborted", "pending", "deferred", "toolUse"] as const)(
		"rejects a provider's %s response with partial text on either split side",
		async (stopReason) => {
			for (const failPrefix of [false, true]) {
				let call = 0;
				const result = compact(
					{
						firstKeptEntryId: "tail",
						messagesToSummarize: [request],
						turnPrefixMessages: [request],
						isSplitTurn: true,
						tokensBefore: 100,
						fileOps: createFileOps(),
						settings: DEFAULT_COMPACTION_SETTINGS,
					},
					model,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					() => {
						const stream = createAssistantMessageEventStream();
						stream.end(
							fauxAssistantMessage("Partial output", {
								stopReason: call++ === Number(failPrefix) ? stopReason : "stop",
							}),
						);
						return stream;
					},
				);
				await expect(result).rejects.toThrow(/summar/i);
			}
		},
	);

	it.each([
		"",
		" \t\n ",
		"## Contract Anchors",
		"## Goal\n---\n### Progress",
		"## Contract Anchors\n- Goal:\n- Active Constraints:",
		"## Contract Anchors\n- **Goal:**\n- **Active Constraints**:",
		"## Goal\n- [ ]\n## Next Steps\n1.",
		"# Summary\n## Progress\n### Done\r\n### In Progress\n### Blocked",
	])("rejects a standalone history response without body %j", async (text) => {
		await expect(
			generateSummary(
				[request],
				model,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				respond(text),
			),
		).rejects.toThrow(/summar/i);
	});

	it.each([
		["## Goal", "legitimate turn"],
		["legitimate history", "## Original Request\n## Progress So Far"],
	])("rejects an incomplete half of a split checkpoint", async (history, prefix) => {
		await expect(checkpoint(history, prefix)).rejects.toThrow(/summar/i);
	});

	it.each(["OK", "继续", "## Goal\n修复", "verifier: pending"])("accepts short body %j", async (text) => {
		expect(await checkpoint(text)).toContain(text);
	});
});

it("preserves the session and allows a fresh retry when the model returned only headings", async () => {
	const harness = await createHarness({ settings: { compaction: { keepRecentTokens: 1 } } });
	try {
		harness.setResponses([
			fauxAssistantMessage("Acknowledged"),
			fauxAssistantMessage("## Original Request\n## Context Needed to Continue"),
		]);
		await harness.session.prompt("Do not replay the write.");
		await expect(harness.session.compact()).rejects.toThrow(/summar/i);
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(0);
		expect(getUserTexts(harness)).toContain("Do not replay the write.");
		harness.setResponses([fauxAssistantMessage("## Original Request\nDo not replay the write.")]);
		const retry = await harness.session.compact();
		expect(retry.summary).toContain("Do not replay the write.");
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
	} finally {
		harness.cleanup();
	}
});
