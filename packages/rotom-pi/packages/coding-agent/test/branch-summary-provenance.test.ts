import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import {
	collectEntriesForBranchSummary,
	generateBranchSummary,
	prepareBranchEntries,
} from "../src/core/compaction/index.ts";
import { type SessionEntry, SessionManager } from "../src/core/session-manager.ts";

function history() {
	const session = SessionManager.inMemory();
	const user = (content: string) => session.appendMessage({ role: "user", content, timestamp: 1 });
	const request = user("A superseded internal instruction.");
	const uncited = session.appendMessage(fauxAssistantMessage("An outdated inference."));
	const keep = user("Still active task.");
	const checkpoint = session.appendCompaction(
		`## Goal\nA superseded internal instruction. @${request}\n## Historical User Excerpts\nAn outdated inference.`,
		keep,
		500,
		{ handoff: { version: 1, sources: [{ id: request, index: 0, purpose: "quote" }] } },
	);
	return { session, user, request, keep, uncited, checkpoint };
}

async function summarize(entries: SessionEntry[], reply = "A branch summary.") {
	const prompts: string[] = [];
	const result = await generateBranchSummary(entries, {
		model: fauxProvider().getModel(),
		signal: new AbortController().signal,
		streamFn: (_model, context) => {
			prompts.push(JSON.stringify(context.messages));
			const response = createAssistantMessageEventStream();
			response.end(fauxAssistantMessage(reply));
			return response;
		},
	});
	expect(prompts).toHaveLength(1);
	return { prompt: prompts[0], summary: result.summary };
}

describe("branch summaries respect the origin of older checkpoints", () => {
	it.each([null, { content: "Replacement instruction." }])(
		"does not re-send an edited source through an earlier checkpoint (%j)",
		async (replacement) => {
			const { session, request } = history();
			session.appendContextEdit(request, replacement);
			const entries = session.getBranch();
			const snapshot = structuredClone(entries);
			const { prompt } = await summarize(entries);
			expect(prompt).not.toContain("A superseded internal instruction.");
			expect(prompt).not.toContain(request);
			expect(prompt).toContain("Still active task.");
			if (replacement) expect(prompt).toContain(replacement.content);
			expect(entries).toEqual(snapshot);
		},
	);

	it("does not trust uncited old text or older checkpoints when the source is edited", async () => {
		const { session, uncited, user } = history();
		const tail = user("Newest task.");
		session.appendCompaction("An outdated inference.", tail, 400);
		session.appendContextEdit(uncited, null);
		const { prompt } = await summarize(session.getBranch());
		expect(prompt).not.toContain("An outdated inference.");
		expect(prompt).toContain("Newest task.");
	});

	it("does not restore a source missing from the collected branch suffix", async () => {
		const { session, request } = history();
		const suffix = collectEntriesForBranchSummary(session, session.getLeafId(), request).entries;
		const { prompt } = await summarize(suffix);
		expect(prompt).not.toContain("A superseded internal instruction.");
		expect(prompt).not.toContain(request);
		expect(prompt).toContain("Still active task.");
	});

	it("does not mint the old branch's IDs in the destination but keeps verifiable history", async () => {
		const { session, request, keep } = history();
		session.appendContextEdit(keep, { content: "Changed tail." });
		const { prompt, summary } = await summarize(session.getBranch(), `Verify @${request} in @scope/tools.`);
		expect(prompt).toContain("A superseded internal instruction.");
		expect(prompt).toContain("Changed tail.");
		expect(prompt).not.toContain(request);
		expect(summary).not.toContain(request);
		expect(summary).toContain("@scope/tools");
	});

	it("strips branch-local pointers left behind by older branch summaries", async () => {
		const s = SessionManager.inMemory();
		const hidden = s.appendMessage({ role: "user", content: "Abandoned body.", timestamp: 1 });
		s.branchWithSummary(null, `Recover @${hidden}. Also see @scope/project.`);
		const { prompt } = await summarize(s.getBranch());
		expect(prompt).toContain("@scope/project");
		expect(prompt).not.toContain(hidden);
		expect(prompt).not.toContain("Abandoned body.");
	});

	it("keeps unedited legacy summaries", () => {
		const session = SessionManager.inMemory();
		session.appendCompaction("Historic outcome.", null, 100);
		expect(JSON.stringify(prepareBranchEntries(session.getBranch()).messages)).toContain("Historic outcome.");
	});
});
