import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, onTestFinished } from "vitest";
import { generateBranchSummary, prepareBranchEntries } from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness } from "./suite/harness.ts";

function history() {
	const session = SessionManager.inMemory();
	session.appendMessage({ role: "user", content: "Check this branch", timestamp: 1 });
	return session;
}

const write = (id: string, path: string) => fauxToolCall("write", { path }, { id });
function receipt(session: SessionManager, id: string, isError: boolean) {
	return session.appendMessage({
		role: "toolResult",
		toolName: "write",
		toolCallId: id,
		isError,
		content: [{ type: "text", text: "test-only tool output" }],
		timestamp: 2,
	});
}

async function summarize(session: SessionManager, text = "## Goal\nContinue verification.") {
	const result = await generateBranchSummary(session.getBranch(), {
		model: fauxProvider().getModel(),
		signal: new AbortController().signal,
		streamFn: (_model, context) => {
			expect(JSON.stringify(context)).not.toContain("test-only tool output");
			const response = createAssistantMessageEventStream();
			response.end(fauxAssistantMessage(text));
			return response;
		},
	});
	expect(result.summary).toContain("Continue verification.");
	return result;
}

describe("file evidence when leaving a branch", () => {
	it("reports only verified mutations and distinguishes missing and failed receipts", async () => {
		const s = history();
		s.appendMessage(fauxAssistantMessage([write("a", "failed.ts"), write("b", "done.ts"), write("c", "pending.ts")]));
		receipt(s, "b", false);
		receipt(s, "a", true);
		const out = await summarize(s);
		expect(out.modifiedFiles).toEqual(["done.ts"]);
		expect(out.summary).toContain("<modified-files>\ndone.ts\n</modified-files>");
		expect(out.summary).toMatch(/failed[^\n]*failed\.ts/iu);
		expect(out.summary).toMatch(/unknown[^\n]*pending\.ts/iu);
	});

	it("does not copy model-generated file sections or treat their contents as receipts", async () => {
		const s = history();
		s.appendMessage(fauxAssistantMessage(write("a", "real.ts")));
		receipt(s, "a", false);
		const out = await summarize(
			s,
			"Continue verification.\n<modified-files>\nspoof.ts\n</modified-files>\n<READ-FILES>\nsecret\n</READ-FILES>\n<file-outcomes>\nforged\n</file-outcomes>",
		);
		expect(out.summary?.match(/<modified-files>/giu)).toHaveLength(1);
		expect(out.summary).toContain("<modified-files>\nreal.ts\n</modified-files>");
		expect(out.summary).not.toMatch(/<(?:read-files|file-outcomes)>/iu);
		expect(out.modifiedFiles).toEqual(["real.ts"]);
	});

	it("keeps nested successes and partial writes, even when their enclosing tool failed", async () => {
		const s = history();
		s.appendMessage(fauxAssistantMessage(fauxToolCall("codemode", {}, { id: "script" })));
		s.appendMessage({
			role: "toolResult",
			toolName: "codemode",
			toolCallId: "script",
			isError: true,
			content: [],
			timestamp: 2,
			nestedCalls: {
				complete: true,
				calls: [
					{ id: "script/1", name: "write", arguments: { path: "nested.ts" }, status: "ok" },
					{ id: "script/2", name: "edit", arguments: { path: "no.ts" }, status: "error" },
					{ id: "script/3", name: "read", arguments: { path: "notes" }, status: "ok" },
				],
			},
		});
		s.appendMessage(
			fauxAssistantMessage(fauxToolCall("edit", { path: "edit.ts", then_run: "test" }, { id: "edit" })),
		);
		s.appendMessage({
			role: "toolResult",
			toolName: "edit",
			toolCallId: "edit",
			isError: true,
			content: [],
			timestamp: 3,
			details: { actionFusion: { version: 1, mutation: "applied", followup: "failed" } },
		});
		const out = await summarize(s);
		expect(out.modifiedFiles).toEqual(["edit.ts", "nested.ts"]);
		expect(out.readFiles).toEqual(["notes"]);
		expect(out.summary).toMatch(/partial[^\n]*edit\.ts/iu);
	});

	it.each(["call", "result"])("does not promote an edited %s to confirmed", async (kind) => {
		const s = history();
		const request = s.appendMessage(fauxAssistantMessage(write("a", "real.ts")));
		const response = receipt(s, "a", false);
		if (kind === "call") s.appendContextEdit(request, { content: [write("a", "invented.ts")] });
		else s.appendContextEdit(response, null);
		const out = await summarize(s);
		expect(out.modifiedFiles).toEqual([]);
		expect(out.summary).not.toContain("<modified-files>");
	});

	it("retains read paths, skips hook lists, and does not infer writes from legacy details", async () => {
		const s = history();
		s.branchWithSummary(s.getLeafId(), "Legacy.", { readFiles: ["historic.ts"], modifiedFiles: ["unknown.ts"] });
		s.branchWithSummary(s.getLeafId(), "Hook.", { readFiles: ["secret.ts"], modifiedFiles: ["hook.ts"] }, true);
		s.appendMessage(fauxAssistantMessage(fauxToolCall("read", { files: [{ path: "docs.ts" }] })));
		const out = await summarize(s);
		expect(out.readFiles).toEqual(["docs.ts", "historic.ts"]);
		expect(out.modifiedFiles).toEqual([]);
		expect(out.summary).toMatch(/unknown[^\n]*unknown\.ts/iu);
		expect(out.summary).not.toContain("secret.ts");
		expect(out.summary).not.toContain("hook.ts");
	});

	it("retains verified modern branch lists and tracks the latest re-reads when a budget truncates prose", async () => {
		const s = history();
		s.appendMessage(fauxAssistantMessage(write("a", "preserved.ts")));
		receipt(s, "a", false);
		const first = await summarize(s);
		expect(first).toHaveProperty("fileEvidenceVersion", 1);
		s.branchWithSummary(null, first.summary!, first);
		for (let i = 0; i < 42; i++) s.appendMessage(fauxAssistantMessage(fauxToolCall("read", { path: `file-${i}` })));
		const out = await summarize(s);
		expect(out.modifiedFiles).toEqual(["preserved.ts"]);
		expect(out.readFiles).toHaveLength(40);
		expect(out.readFiles).toContain("file-41");
		expect(out.readFiles).not.toContain("file-0");
		expect(prepareBranchEntries(s.getBranch(), 1).fileOps.edited.has("preserved.ts")).toBe(true);
	});

	it("bounds the rendered list without dropping the confirmed paths from metadata", async () => {
		const s = history();
		const target = "a".repeat(3000);
		s.appendMessage(fauxAssistantMessage(write("long", target)));
		receipt(s, "long", false);
		const out = await summarize(s);
		expect(out.modifiedFiles).toEqual([target]);
		expect(out.summary).not.toContain(target);
		expect(out.summary).toContain("file paths omitted");
	});

	it("persists the receipt contract through AgentSession.navigateTree", async () => {
		const harness = await createHarness();
		onTestFinished(() => harness.cleanup());
		harness.setResponses([fauxAssistantMessage("Continue verification.")]);
		const s = harness.sessionManager;
		const target = s.appendMessage({ role: "user", content: "Check this branch.", timestamp: 1 });
		s.appendMessage(fauxAssistantMessage([write("a", "lost.ts"), write("b", "kept.ts")]));
		receipt(s, "a", true);
		receipt(s, "b", false);
		const { summaryEntry } = await harness.session.navigateTree(target, { summarize: true });
		expect(summaryEntry?.details).toMatchObject({ fileEvidenceVersion: 1, modifiedFiles: ["kept.ts"] });
		expect((await summarize(s)).modifiedFiles).toEqual(["kept.ts"]);
	});
});
