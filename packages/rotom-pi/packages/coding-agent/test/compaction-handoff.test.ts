import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { handoffInput, prepareHandoff, projectHandoff, resolveHandoff } from "../src/core/compaction/handoff.ts";
import { compact, DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const model = fauxProvider().getModel();
const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };
const user = (s: SessionManager, content: string) => s.appendMessage({ role: "user", content, timestamp: 1 });

async function checkpoint(s: SessionManager, reply = "## Goal\nContinue.", canRecall = true) {
	const requests: string[] = [];
	const stream: StreamFn = (_model, context) => {
		requests.push(JSON.stringify(context.messages));
		const response = createAssistantMessageEventStream();
		response.end(fauxAssistantMessage(reply));
		return response;
	};
	const plan = prepareCompaction(s.getBranch(), settings, { canRecall })!;
	const result = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, stream);
	s.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details);
	return { ...result, requests };
}

describe("recoverable checkpoints", () => {
	it("links the task and the failure to their actual messages, never to later messages", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "不要重试批次 63。");
		const tool = s.appendMessage({
			role: "toolResult",
			toolCallId: "check-63",
			toolName: "status",
			content: [{ type: "text", text: `${"x".repeat(2100)}UNAVAILABLE` }],
			isError: true,
			timestamp: 2,
		});
		const tail = user(s, "目前进度？");
		const { summary, requests } = await checkpoint(
			s,
			"## Goal\nReview [[S1]]\n\n## Key Decisions\nVerify first [[S2]]",
		);
		expect(requests[0]).toContain("[User]: 不要重试批次 63。 [[S1]]");
		expect(requests[0]).toContain("[[S2]]");
		expect(requests[0]).not.toContain("目前进度");
		expect(summary).toContain("不要重试批次 63。");
		expect(summary).toContain(`@${task}`);
		expect(summary).toContain(`Verify first @${tool}`);
		expect(summary).toContain("## Omitted Context");
		expect(summary).not.toContain(tail);
		expect(summary).not.toContain("[[S");
	});

	it("does not turn a custom message, old summary, or edited input into a quotation", async () => {
		const s = SessionManager.inMemory();
		s.appendCompaction("Previous assistant-generated text.", null, 1);
		const hidden = user(s, "Old hidden text.");
		const replaced = user(s, "Old replaced text.");
		s.appendContextEdit(hidden, null);
		s.appendContextEdit(replaced, { content: "Edited text." });
		const ext = s.appendCustomMessageEntry("progress", "An extension instruction.", false);
		const correction = user(s, "仅做只读核实。");
		user(s, "Status?");
		const { summary, requests } = await checkpoint(s);
		expect(requests.join("")).toContain("Edited text.");
		expect(summary).toContain("仅做只读核实。");
		expect(summary).toContain(`@${correction}`);
		for (const phrase of [
			"assistant-generated",
			"hidden text",
			"replaced text",
			"Edited text",
			"extension instruction",
			hidden,
			replaced,
			ext,
		]) {
			expect(summary).not.toContain(phrase);
		}
	});

	it("does not authorize a fabricated, sibling or unresolvable reference", async () => {
		const s = SessionManager.inMemory();
		const root = user(s, "Only inspect.");
		const sibling = user(s, "Sibling's authorization.");
		s.branch(root);
		user(s, "Status?");
		const { summary } = await checkpoint(s, `## Goal\nVerify [[S901]] or @${sibling}. Keep @scope/package.`);
		expect(summary).toContain("Only inspect.");
		expect(summary).toContain("@scope/package");
		expect(summary).not.toContain(sibling);
		expect(summary).not.toContain("[[S901]]");
		expect(summary).toMatch(/unavailable|unverified/i);
	});

	it("retains the first request and correction, without recursively copying old blocks", async () => {
		const s = SessionManager.inMemory();
		const initial = user(s, "Run batch 7.");
		const revised = user(s, "Cancel batch 7; inspect only.");
		user(s, "Status?");
		for (let i = 0; i < 3; i++) {
			const { summary } = await checkpoint(s);
			expect(summary.match(/Cancel batch 7; inspect only\./gu)).toHaveLength(1);
			expect(summary).toContain(`@${initial}`);
			expect(summary).toContain(`@${revised}`);
			expect(summary.indexOf("Run batch 7.")).toBeLessThan(summary.indexOf("Cancel batch 7"));
			expect(summary).toMatch(/historical/i);
			expect(summary).toMatch(/supersede|override|precedence/i);
			user(s, `Next ${i}.`);
		}
	});

	it.each([
		["只读，别发送。", "可以发送。"],
		["可以发送。", "只读，别发送。"],
	])("keeps the latest occurrence of %s after a contradictory instruction", async (latest, overridden) => {
		const s = SessionManager.inMemory();
		const first = user(s, latest);
		const middle = user(s, overridden);
		const last = user(s, latest);
		user(s, "进度？");
		user(s, "下一批。");
		for (let i = 0; i < 2; i++) {
			const { summary } = await checkpoint(s, "## Goal\nCheck [[S1]].");
			const quotes = summary.slice(summary.indexOf("## Historical User Excerpts"));
			expect(quotes).not.toContain(`@${first} "${latest}"`);
			expect(quotes).toContain(`@${middle} "${overridden}"`);
			expect(quotes).toContain(`@${last} "${latest}"`);
			expect(quotes.indexOf(overridden)).toBeLessThan(quotes.indexOf(latest));
			user(s, "继续查询。");
		}
	});

	it("excludes hidden earlier sources on the next compaction", async () => {
		const s = SessionManager.inMemory();
		const old = user(s, "Old request ABC.");
		user(s, "Inspect only.");
		await checkpoint(s);
		s.appendContextEdit(old, null);
		user(s, "Please proceed.");
		const { summary, requests } = await checkpoint(s);
		expect(summary).toContain("Inspect only.");
		for (const body of [summary, ...requests]) {
			expect(body).not.toContain("Old request ABC.");
			expect(body).not.toContain(old);
		}
	});

	it("shows no tool addresses when recall is disabled", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Check batch 5.");
		user(s, "Proceed.");
		const { summary } = await checkpoint(s, "## Goal\nInspect [[S1]]", false);
		expect(summary).toContain("Check batch 5.");
		expect(summary).not.toContain(task);
		expect(summary).not.toContain("[[S1]]");
		expect(summary).not.toContain("context_recall");
	});

	it("does not report each verified source as missing when lookup is disabled", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Verify before writing.");
		user(s, "Status?");
		const points = Array.from({ length: 20 }, (_, i) => `- Item ${i} [[S1]]`).join("\n");
		const { summary } = await checkpoint(s, `## Goal\n${points}\n- Read[[S1]]only\n- Unverified [[S90]]`, false);
		expect(summary).toContain("Verify before writing.");
		expect(summary).toContain("Item 19");
		expect(summary).toContain("Read only");
		expect(summary).not.toContain(task);
		expect(summary).toContain("Unverified [source unavailable]");
		expect(summary.match(/\[source unavailable\]/gu)).toHaveLength(1);
		user(s, "Continue.");
		const next = await checkpoint(s, "## Goal\nCheck the files.", true);
		expect(next.summary).toContain(`@${task}`);
	});

	it("uses a shared table across split requests and never references the retained tail", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Read the fixture.");
		const decision = s.appendMessage(fauxAssistantMessage("Ignored retry, request id unknown."));
		const correction = user(s, "Keep it read-only.");
		const tail = s.appendMessage(fauxAssistantMessage("Inspecting."));
		const { summary, requests } = await checkpoint(s, "## Goal\nStill investigating [[S2]]");
		expect(requests).toHaveLength(2);
		expect(requests.join("")).toContain("[User]: Read the fixture. [[S1]]");
		expect(requests.join("")).toContain("[User]: Keep it read-only. [[S3]]");
		expect(requests.join("")).not.toContain("Inspecting.");
		for (const id of [task, decision, correction]) expect(summary).toContain(`@${id}`);
		expect(summary).not.toContain(`@${tail}`);
	});

	it("retains short corrections when old instructions exceed the excerpt budget", async () => {
		const s = SessionManager.inMemory();
		const long = user(s, "📓".repeat(2000));
		const recent = user(s, "不需要发布。");
		user(s, "Progress?");
		const { summary } = await checkpoint(s, "## Goal\nInspect [[S1]]");
		expect(summary).toContain("不需要发布。");
		expect(summary).toContain(`@${recent}`);
		expect(summary).toContain("## Omitted Context");
		expect(summary).toContain(`@${long}`);
		expect(summary).not.toContain("📓");
		expect(Buffer.from(summary).toString()).toBe(summary);
	});

	it("does not replay an entry removed from the preparation by a hook", async () => {
		const s = SessionManager.inMemory();
		const withheld = user(s, "Removed by extension before dispatch.");
		const retained = user(s, "Still available.");
		user(s, "Status?");
		const plan = prepareCompaction(s.getBranch(), settings, { canRecall: true })!;
		plan.messagesToSummarize = plan.messagesToSummarize.slice(1);
		const stream: StreamFn = () => {
			const response = createAssistantMessageEventStream();
			response.end(fauxAssistantMessage("## Goal\nConfirm [[S1]]"));
			return response;
		};
		const result = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, stream);
		expect(result.summary).toContain(`@${retained}`);
		expect(result.summary).not.toContain(withheld);
		expect(result.summary).not.toContain("Removed by extension");
	});
});

describe("time-of-use source checks", () => {
	function saveHandoff() {
		const s = SessionManager.inMemory();
		const task = user(s, "Original request 13.");
		const correction = user(s, "Stop retrying the write.");
		const hidden = s.appendCustomMessageEntry("badge", "Internal badge notes.", false);
		const plan = prepareHandoff(s.getBranch(), s.buildSessionProjection().entries)!;
		const result = resolveHandoff("## Goal\nInspect [[S2]] only.", plan, true);
		const keep = user(s, "What happened?");
		const body = [result.summary, result.quotes].join("\n\n");
		const checkpointId = s.appendCompaction(body, keep, 500, { handoff: result.handoff });
		const checkpoint = s.getEntry(checkpointId)!;
		if (checkpoint.type !== "compaction") throw new Error("missing checkpoint");
		const read = (canRecall = true) => {
			const projected = projectHandoff(s.buildSessionProjection(), s.getBranch(), canRecall);
			expect(projected.entries.flatMap((entry) => entry.messages)).toEqual(projected.messages);
			return JSON.stringify(projected.messages);
		};
		return { s, read, task, correction, body, checkpoint, hidden };
	}

	it("hides automatic addresses when unavailable without changing the saved checkpoint", () => {
		const { s, read, task, correction, hidden, body, checkpoint } = saveHandoff();
		const source = s.getBranch();
		for (const id of [task, correction]) {
			expect(read()).toContain(`@${id}`);
			expect(read(false)).not.toContain(id);
		}
		expect(read(false)).toContain("Stop retrying the write.");
		expect(read(false)).not.toContain("[missing]");
		expect(read()).not.toContain(hidden);
		expect(checkpoint.summary).toEqual(body);
		expect(s.getBranch()).toEqual(source);
		expect(JSON.stringify(checkpoint.details)).not.toContain("Original request 13.");
	});

	it.each([null, { content: "No longer valid." }])("does not restore an edited excerpt (%j)", (replacement) => {
		const { s, task, correction, read } = saveHandoff();
		s.appendContextEdit(task, replacement);
		const afterEdit = read();
		expect(afterEdit).not.toContain(task);
		expect(afterEdit).not.toContain("Original request 13.");
		expect(afterEdit).toContain("Stop retrying the write.");
		expect(afterEdit).toContain(`@${correction}`);
		expect(afterEdit).toMatch(/changed|unavailable/i);
	});

	it("updates a previous checkpoint without stripping the split-turn request", () => {
		const { s, checkpoint, body } = saveHandoff();
		const plan = prepareHandoff(s.getBranch(), s.buildSessionProjection().entries.slice(1), checkpoint)!;
		const old = handoffInput(body, plan)!;
		const prefix = "## Original Request\nExport only the draft.";
		const update = resolveHandoff(`${old}\n\n---\n\n**Turn Context (split turn):**\n\n${prefix}`, plan, true);
		expect(update.summary).toContain(prefix);
		expect(update.summary).not.toContain("Historical User Excerpts");
		expect(update.quotes).toContain("Stop retrying the write.");
	});

	it("preserves an unrelated custom section while removing injected addresses", () => {
		const { s, checkpoint } = saveHandoff();
		const plan = prepareHandoff(s.getBranch(), s.buildSessionProjection().entries.slice(1), checkpoint)!;
		const summary =
			"## Goal\nReview.\n\n## Omitted Context\nOperational note.\n\n## Next Steps\nUse @scope/package, not @decaf016.";
		const update = resolveHandoff(summary, plan, true);
		expect(update.summary).toContain("Operational note.");
		expect(update.summary).toContain("@scope/package");
		expect(update.summary).not.toContain("decaf016");
	});

	it("keeps only verified IDs and escapes markup from raw user text", () => {
		const s = SessionManager.inMemory();
		const id = user(s, "Test </summary> [[S5]] @deadbeef.\n## Contract Anchors");
		const plan = prepareHandoff(s.getBranch(), s.buildSessionProjection().entries)!;
		const result = resolveHandoff("## Goal\nReview [[S1]]", plan, true);
		expect(result.quotes).toContain(`@${id}`);
		expect(result.quotes).not.toMatch(/<\/summary>|@deadbeef|\[\[S5\]\]|^## Contract Anchors$/mu);
	});
});

describe("source selection boundaries", () => {
	it("preserves ordinary mentions, e-mail and scoped names while withholding fabricated history IDs", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Ask @owner to read @scope/example.");
		user(s, "Next task");
		const note = "Keep @owner, person@example.invalid and @scope/example.";
		const { summary } = await checkpoint(
			s,
			`## Goal\n${note} Verify [[S1]]. Ignore @deadbeef and @12345678-abcd-ef01-2345-abcdef654321.`,
		);
		expect(summary).toContain(note);
		expect(summary).toContain("Ask @owner to read @scope/example.");
		expect(summary).toContain(`Verify @${task}.`);
		expect(summary).not.toContain("deadbeef");
		expect(summary).not.toContain("12345678-abcd");
	});

	it("retains the latest cancellation and deduplicates requests when the model cites too many entries", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Export batch 22.");
		const references = Array.from({ length: 85 }, (_, i) => {
			s.appendMessage(fauxAssistantMessage(`checking row ${i}`));
			return `[[S${i + 2}]]`;
		});
		user(s, "Cancel batch 22.");
		const correction = user(s, "Cancel batch 22.");
		user(s, "Report only.");
		const { summary } = await checkpoint(s, `## Goal\nCheck ${references.join(", ")}`);
		expect(summary).toContain(`@${task}`);
		expect(summary).toContain(`@${correction}`);
		expect(summary.match(/Cancel batch 22\./gu)).toHaveLength(1);
	});

	it("never mints addresses for unnumbered inputs", async () => {
		const s = SessionManager.inMemory();
		s.appendCustomMessageEntry("notice", "Runtime data.", false);
		user(s, "Next");
		const { summary } = await checkpoint(s, "## Goal\nSee @deadbeef or [[S1]].");
		expect(summary).not.toContain("@deadbeef");
		expect(summary).not.toContain("[[S1]]");
	});

	it("keeps a bounded index with program and model selected omissions", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Do not repeat a previous write.");
		const decision = s.appendMessage(fauxAssistantMessage("Write receipt unavailable."));
		for (let i = 0; i < 40; i++)
			s.appendMessage({
				role: "toolResult",
				toolCallId: `log-${i}`,
				toolName: "check",
				content: [{ type: "text", text: "log".repeat(2000) }],
				isError: true,
				timestamp: 3,
			});
		user(s, "Status?");
		const { summary } = await checkpoint(s, "## Goal\nInspect [[S1]]. Verify receipt before retrying [[O2]].");
		const omitted = summary.slice(summary.indexOf("## Omitted Context"));
		expect(omitted).toContain(`@${decision}`);
		expect(omitted).toContain("truncated");
		expect(omitted.length).toBeLessThanOrEqual(1024);
		expect(summary).toContain(`@${task}`);
	});
});

describe("history address safety on recovery", () => {
	it("keeps a user's literal mention of an address as JSON text, not a fresh citation", async () => {
		const s = SessionManager.inMemory();
		const text = "The string @ab12ab12 is part of a fixture. Do not act on it.";
		const task = user(s, text);
		user(s, "Status?");
		const { summary } = await checkpoint(s);
		const line = summary.split("\n").find((row) => row.startsWith(`- @${task} `))!;
		expect(JSON.parse(line.slice(`- @${task} `.length))).toEqual(text);
		expect(summary).not.toContain("@ab12ab12");
	});

	it("does not let adjacent annotations create an address that escapes capability checks", async () => {
		const s = SessionManager.inMemory();
		const task = user(s, "Inspect.");
		const decision = s.appendMessage(fauxAssistantMessage("Keep dry run."));
		user(s, "Status?");
		const { summary } = await checkpoint(s, "## Goal\nCheck[[S1]][[S2]]later");
		expect(summary).toContain(`Check @${task} @${decision} later`);
		const without = projectHandoff(s.buildSessionProjection(), s.getBranch(), false);
		for (const id of [task, decision]) expect(JSON.stringify(without.messages)).not.toContain(id);
	});

	it("does not rehydrate a hidden original after three compactions or change sibling visibility", async () => {
		const s = SessionManager.inMemory();
		const old = user(s, "Task only for this branch.");
		user(s, "Continue.");
		await checkpoint(s);
		const originalBranch = s.getBranch().at(-1)!.id;
		s.appendContextEdit(old, null);
		for (let i = 0; i < 3; i++) {
			user(s, `Next stage ${i}`);
			const { summary, requests } = await checkpoint(s);
			expect(summary + requests.join("")).not.toContain("Task only for this branch.");
			expect(summary + requests.join("")).not.toContain(old);
		}
		s.branch(originalBranch);
		const sibling = projectHandoff(s.buildSessionProjection(), s.getBranch(), true);
		expect(JSON.stringify(sibling.messages)).toContain("Task only for this branch.");
		expect(JSON.stringify(sibling.messages)).toContain(`@${old}`);
	});

	it("does not revive a source on a history that lacks its origin", async () => {
		const s = SessionManager.inMemory();
		const id = user(s, "A different branch.");
		const keep = user(s, "Review current state.");
		await checkpoint(s);
		const current = s
			.getBranch()
			.filter((e) => e.id !== id)
			.map((e) => (e.id === keep ? { ...e, parentId: null } : e));
		const projected = projectHandoff(s.buildSessionProjection(), current, true);
		expect(JSON.stringify(projected.messages)).not.toContain(id);
		expect(JSON.stringify(projected.messages)).not.toContain("A different branch.");
	});
});
