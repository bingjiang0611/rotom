import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { compact, DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };
const model = fauxProvider().getModel();
const path = "actual.txt";
const write = (file: string, id = "w") => fauxToolCall("write", { path: file }, { id });
const ask = (s: SessionManager) => s.appendMessage({ role: "user", content: "Continue.", timestamp: 1 });
const result = (s: SessionManager, id = "w") =>
	s.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "write",
		content: [{ type: "text", text: "OK" }],
		isError: false,
		timestamp: 2,
	});

async function save(s: SessionManager) {
	s.appendMessage(fauxAssistantMessage("Results reviewed."));
	const tail = ask(s);
	const plan = prepareCompaction(s.getBranch(), settings)!;
	const summary = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, () => {
		const stream = createAssistantMessageEventStream();
		stream.end(fauxAssistantMessage("## Goal\nContinue checking outputs."));
		return stream;
	});
	s.appendCompaction(summary.summary, summary.firstKeptEntryId, summary.tokensBefore, summary.details);
	return { ...summary, tail, previousFileList: plan.previousSummaryFileListSuffix };
}

describe("checkpoint evidence after context edits", () => {
	it("does not attach the original success receipt to a replacement with the same ID", async () => {
		const s = SessionManager.inMemory();
		ask(s);
		const original = s.appendMessage(fauxAssistantMessage(write(path)));
		result(s);
		s.appendContextEdit(original, { content: [write("never-written.txt")] });
		const first = await save(s);
		expect(first.summary).not.toContain("<modified-files>");
		expect(first.summary).not.toMatch(/Modified Files:.*never-written/u);
		expect(JSON.stringify(first)).not.toContain(path);
	});

	it("does not attach a replacement result to a real call, preserving other parallel outcomes", async () => {
		const s = SessionManager.inMemory();
		ask(s);
		s.appendMessage(fauxAssistantMessage([write(path), write("other.txt", "other")]));
		const receipt = result(s);
		result(s, "other");
		s.appendContextEdit(receipt, { content: "replacement" });
		const first = await save(s);
		expect(first.summary).toContain("<modified-files>\nother.txt\n</modified-files>");
		expect(first.summary).toMatch(/unknown[^\n]*actual\.txt/iu);
	});

	it.each(["call", "result", "hidden call"])("ignores nested metadata from an edited %s", async (kind) => {
		const s = SessionManager.inMemory();
		ask(s);
		const script = s.appendMessage(fauxAssistantMessage(fauxToolCall("codemode", {}, { id: "script" })));
		const receipt = s.appendMessage({
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "script",
			content: [{ type: "text", text: "OK" }],
			isError: false,
			timestamp: 1,
			nestedCalls: { complete: true, calls: [{ id: "script/1", name: "write", arguments: { path }, status: "ok" }] },
		});
		s.appendContextEdit(
			kind === "result" ? receipt : script,
			kind === "hidden call" ? null : { content: "replacement" },
		);
		expect(JSON.stringify(await save(s))).not.toContain(path);
	});

	it.each(["original", "receipt"])(
		"does not carry stale evidence when the %s in a summarized prefix changes",
		async (target) => {
			const s = SessionManager.inMemory();
			ask(s);
			const original = s.appendMessage(fauxAssistantMessage(write(path)));
			const receipt = result(s);
			const first = await save(s);
			expect(first.summary).toContain("<modified-files>\nactual.txt\n</modified-files>");
			s.appendContextEdit(
				target === "original" ? original : receipt,
				target === "original" ? null : { content: "replacement" },
			);
			s.appendMessage(fauxAssistantMessage(write("active.txt", "new")));
			result(s, "new");
			for (const current of [await save(s), await save(s)]) {
				expect(current.summary).toContain("<modified-files>\nactive.txt\n</modified-files>");
				expect(JSON.stringify(current)).not.toContain(path);
			}
		},
	);

	it("honors edits in the retained tail that target a call in the summarized prefix", () => {
		const s = SessionManager.inMemory();
		ask(s);
		const original = s.appendMessage(fauxAssistantMessage(write(path)));
		result(s);
		s.appendMessage(fauxAssistantMessage("Results reviewed."));
		const tail = ask(s);
		s.appendContextEdit(original, { content: [write("replacement.ts")] });
		const plan = prepareCompaction(s.getBranch(), settings)!;
		expect(plan.firstKeptEntryId).toBe(tail);
		expect(plan.fileOps.written.size).toBe(0);
	});

	it("retains verified historical edits after an unrelated edit in the kept tail", async () => {
		const s = SessionManager.inMemory();
		ask(s);
		s.appendMessage(fauxAssistantMessage(write(path)));
		result(s);
		const first = await save(s);
		s.appendContextEdit(first.tail, { content: "Only inspect." });
		expect((await save(s)).summary).toContain("<modified-files>\nactual.txt\n</modified-files>");
	});
});
