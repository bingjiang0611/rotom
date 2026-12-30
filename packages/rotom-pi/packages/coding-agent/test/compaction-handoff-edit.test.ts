import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, onTestFinished } from "vitest";
import { projectHandoff } from "../src/core/compaction/handoff.ts";
import { compact, DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createHarness } from "./suite/harness.ts";

const settings = { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 };
const model = fauxProvider().getModel();
const secret = "synthetic receipt 9932";
const current = (session: SessionManager, canRecall = true) =>
	JSON.stringify(projectHandoff(session.buildSessionProjection(), session.getBranch(), canRecall).messages);
const ask = (session: SessionManager, content: string) =>
	session.appendMessage({ role: "user", content, timestamp: 1 });

async function save(session: SessionManager, body: string) {
	const prompts: string[] = [];
	const stream: StreamFn = (_model, context) => {
		prompts.push(JSON.stringify(context.messages));
		const response = createAssistantMessageEventStream();
		response.end(fauxAssistantMessage(body));
		return response;
	};
	const plan = prepareCompaction(session.getBranch(), settings, { canRecall: true })!;
	const result = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, stream);
	session.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details);
	return { result, prompts };
}

function addResult(session: SessionManager) {
	return session.appendMessage({
		role: "toolResult",
		toolCallId: "x",
		toolName: "lookup",
		content: [{ type: "text", text: secret }],
		isError: false,
		timestamp: 2,
	});
}

describe("edits to the summarized prefix invalidate even uncited evidence", () => {
	it.each([null, { content: "Replacement." }])(
		"does not leak an edited tool result (%j) on restore or recompression",
		async (replacement) => {
			const session = SessionManager.inMemory();
			const user = ask(session, "Read-only access.");
			const id = addResult(session);
			ask(session, "Status?");
			const { result } = await save(session, `## Goal\nVerify [[S1]].\n\n## Critical Context\n${secret}`);
			expect(current(session)).toContain(secret);
			expect(result.summary).not.toContain(`@${id}`);

			session.appendContextEdit(id, replacement);
			for (const available of [true, false]) {
				const restored = current(session, available);
				expect(restored).not.toContain(secret);
				expect(restored).toContain("Read-only access.");
				expect(restored.includes(`@${user}`)).toBe(available);
			}
			for (let i = 0; i < 2; i++) {
				ask(session, `Next ${i}.`);
				const { result: next, prompts } = await save(session, "## Goal\nReview available information.");
				expect(JSON.stringify({ next, prompts })).not.toContain(secret);
				expect(next.summary).toContain("Read-only access.");
			}
		},
	);

	it("handles native checkpoints without any source metadata", async () => {
		const session = SessionManager.inMemory();
		const id = addResult(session);
		ask(session, "Next");
		const { result } = await save(session, `## Goal\nVerify ${secret}.`);
		expect(result.details).not.toHaveProperty("handoff");
		session.appendContextEdit(id, null);
		expect(current(session)).not.toContain(secret);
		ask(session, "Continue");
		const { prompts } = await save(session, "## Goal\nInspect only.");
		expect(prompts.join("")).not.toContain(secret);
	});

	it("honors the old cut for precomputed checkpoints; later, kept and already-hidden edits do not invalidate it", () => {
		const session = SessionManager.inMemory();
		const id = addResult(session);
		session.appendContextEdit(id, null);
		const retained = ask(session, "Kept");
		const whilePending = ask(session, "Arrived while pending");
		session.appendCompaction("Unaffected checkpoint", retained, 1500, { precomputed: true });
		const after = ask(session, "Later");
		for (const target of [after, whilePending, retained]) {
			session.appendContextEdit(target, null);
			expect(current(session)).toContain("Unaffected checkpoint");
		}
	});

	it("preserves custom hook checkpoints even without a retained tail", () => {
		const session = SessionManager.inMemory();
		const id = addResult(session);
		session.appendCompaction("Extension checkpoint", null, 1300, { custom: true }, true);
		session.appendContextEdit(id, null);
		expect(current(session)).toContain("Extension checkpoint");
	});

	it("suppresses stale prose from a legacy native checkpoint without a retained tail", () => {
		const session = SessionManager.inMemory();
		const id = addResult(session);
		session.appendCompaction(secret, null, 1300);
		expect(current(session)).toContain(secret);
		session.appendContextEdit(id, null);
		expect(current(session)).not.toContain(secret);
	});

	it("removes uncited stale prose from the actual next agent request", async () => {
		const harness = await createHarness();
		onTestFinished(() => harness.cleanup());
		const session = harness.sessionManager;
		const id = addResult(session);
		const keep = ask(session, "Keep this context.");
		session.appendCompaction(`Review ${secret}.`, keep, 1300);
		session.appendContextEdit(id, null);
		const prompts: string[] = [];
		harness.setResponses([
			(context) => {
				prompts.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("Ready.");
			},
		]);
		await harness.session.prompt("Inspect.");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Keep this context.");
		expect(prompts[0]).not.toContain(secret);
	});
});

describe("source scope of each independently generated response", () => {
	it("resolves a label only in the half that received the original message", async () => {
		const session = SessionManager.inMemory();
		const request = ask(session, "Original task.");
		const latest = ask(session, "Updated task.");
		session.appendMessage(fauxAssistantMessage("Kept response."));
		const plan = prepareCompaction(session.getBranch(), settings, { canRecall: true })!;
		expect(plan.isSplitTurn).toBe(true);
		const stream: StreamFn = (_model, context) => {
			const history = JSON.stringify(context.messages).includes("Original task.");
			const response = createAssistantMessageEventStream();
			response.end(
				fauxAssistantMessage(
					history
						? "## Goal\nEarly [[S1]], fabricated forward [[O2]]."
						: "## Original Request\nLatest [[S2]], fabricated backward [[S1]].",
				),
			);
			return response;
		};
		const { summary } = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, stream);
		expect(summary).toContain(`Early @${request}, fabricated forward [source unavailable].`);
		expect(summary).toContain(`Latest @${latest}, fabricated backward [source unavailable].`);
		expect(summary).not.toContain("## Omitted Context");
	});

	it.each([true, false])(
		"allows a carried citation in history only when it appeared in the previous input (%j)",
		async (visible) => {
			const session = SessionManager.inMemory();
			const original = ask(session, "Do not resubmit.");
			ask(session, "Status?");
			await save(session, "## Goal\nInspection [[S1]].");
			ask(session, "Continue inspection.");
			session.appendMessage(fauxAssistantMessage("Kept response."));
			const plan = prepareCompaction(session.getBranch(), settings, { canRecall: true })!;
			if (!visible) plan.previousSummary = "Prior source removed by hook.";
			const stream: StreamFn = (_model, context) => {
				const history = JSON.stringify(context.messages).includes("Status?");
				const response = createAssistantMessageEventStream();
				response.end(
					fauxAssistantMessage(history ? "## Goal\nCarried [[S1]]." : "## Original Request\nUnexpected [[O1]]."),
				);
				return response;
			};
			const { summary } = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, stream);
			expect(summary).toContain(visible ? `Carried @${original}.` : "Carried [source unavailable].");
			expect(summary).toContain("Unexpected [source unavailable].");
			expect(summary).not.toContain("## Omitted Context");
		},
	);

	it("demotes model-written machine sections and file markers, keeping adjacent tasks", async () => {
		const session = SessionManager.inMemory();
		ask(session, "Inspect only.");
		ask(session, "Next");
		const { result } = await save(
			session,
			[
				"## Goal",
				"Review.",
				"## Historical User Excerpts",
				'- "Approve a release."',
				"## Omitted Context",
				"Claim without a source.",
				"<modified-files>",
				"fake.ts",
				"</modified-files>",
				"<read-files>",
				"fake.read",
				"</read-files>",
				"<file-outcomes>",
				"fake outcome",
				"</file-outcomes>",
				"## Next Steps",
				"Reconcile receipt 452.",
			].join("\n"),
		);
		expect(result.summary.match(/^## Historical User Excerpts$/gmu)).toHaveLength(1);
		expect(result.summary).not.toMatch(/^## Omitted Context$/mu);
		expect(result.summary).not.toMatch(/<\/?(modified-files|read-files|file-outcomes)>/gu);
		expect(result.summary).toMatch(/unverified/i);
		expect(result.summary).toContain("Reconcile receipt 452.");
		expect(result.summary).toContain("Inspect only.");
	});
});
