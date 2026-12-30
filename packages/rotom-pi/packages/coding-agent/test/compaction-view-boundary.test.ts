import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { prepareHandoff, resolveHandoff } from "../src/core/compaction/handoff.ts";
import {
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	prepareCompaction,
	serializeMessagesForSummary,
} from "../src/core/compaction/index.ts";
import { projectForCompaction } from "../src/core/compaction/request-view.ts";
import { SessionManager } from "../src/core/session-manager.ts";

it("merges identical unavailable lookup hints without inventing missing sources beyond the index limit", () => {
	const s = SessionManager.inMemory();
	for (let i = 1; i <= 75; i++) {
		s.appendMessage({
			role: "toolResult",
			toolCallId: `r${i}`,
			toolName: "read",
			content: [{ type: "text", text: `log ${i}` }],
			isError: false,
			timestamp: i,
		});
	}
	const plan = prepareHandoff(s.getBranch(), s.buildSessionProjection().entries)!;
	for (const source of plan.sources) plan.truncated.add(source.code);
	const refs = plan.sources.map((s) => s.code).join(" ");
	const result = resolveHandoff(`## Goal\nAudit ${refs}`, plan, false);
	expect(result.handoff?.sources.length).toBeLessThanOrEqual(64);
	expect(result.summary).not.toContain("source unavailable");
	expect(result.omitted?.match(/Tool data truncated/gu)).toHaveLength(1);
	expect(result.omitted).toContain("75");
});

it("does not restore a previously omitted quotation just because a later checkpoint cites its address", () => {
	const s = SessionManager.inMemory();
	const first = s.appendMessage({ role: "user", content: "Old permission", timestamp: 1 });
	const keep = s.appendMessage({ role: "user", content: "Inspect only.", timestamp: 2 });
	const id = s.appendCompaction("Previous summary.", keep, 200, {
		handoff: { version: 1, sources: [{ id: first, index: 0, purpose: "omitted" }] },
	});
	const previous = s.getEntry(id);
	if (previous?.type !== "compaction") throw new Error("missing checkpoint");
	const update = resolveHandoff("## Goal\nCheck [[S1]].", prepareHandoff(s.getBranch(), [], previous), true);
	expect(update.summary).toContain(`@${first}`);
	const next = s.appendCompaction(update.summary, keep, 200, { handoff: update.handoff });
	const current = s.getEntry(next);
	if (current?.type !== "compaction") throw new Error("missing update");
	const restored = resolveHandoff("Inspect", prepareHandoff(s.getBranch(), [], current), true);
	expect(restored.quotes ?? "").not.toContain("Old permission");
});

it("tells sizing hooks which result was edited without sharing either edit payload", () => {
	const manager = SessionManager.inMemory();
	const targetId = manager.appendMessage({
		role: "toolResult",
		toolName: "read",
		toolCallId: "r-1",
		content: [{ type: "text", text: "ORIGINAL" }],
		isError: false,
		timestamp: 1,
	});
	manager.appendContextEdit(targetId, { content: [{ type: "text", text: "VISIBLE" }] });
	let seen: unknown;
	const read = (view: { branchEntries: unknown; messages: unknown }) => {
		seen = view.branchEntries;
		return view.messages;
	};
	const extension = { handlers: new Map([["session_compaction_projection", [read]]]) };
	const result = projectForCompaction(manager.buildSessionProjection(), [extension] as never, {
		sessionId: "synthetic",
		branchEntries: manager.getBranch(),
		canCallTool: () => true,
	});
	expect(seen).toContainEqual({ type: "context_edit", targetId });
	expect(JSON.stringify(seen)).not.toMatch(/ORIGINAL|VISIBLE/);
	expect(JSON.stringify(result.messages)).toContain("VISIBLE");
});

it.each(["return", "throw", "async"])(
	"a projection that tries to mutate history cannot change a subsequent request (%s)",
	async (mode) => {
		const s = SessionManager.inMemory();
		s.appendMessage({
			role: "toolResult",
			toolCallId: "1",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "ORIGINAL" }],
			timestamp: 1,
		});
		const branch = s.getBranch();
		const projection = s.buildSessionProjection();
		const before = JSON.stringify(branch);
		const unsafe = (event: Record<string, any>) => {
			const mutate = () => {
				event.messages[0].content[0].text = "OVERWRITTEN";
				event.branchEntries[0].message.toolCallId = "wrong";
			};
			if (mode === "async") return Promise.resolve().then(mutate);
			mutate();
			if (mode === "throw") throw Error("example");
			return event.messages;
		};
		const extension = { handlers: new Map([["session_compaction_projection", [unsafe]]]) };
		const result = projectForCompaction(projection, [extension] as never, {
			sessionId: "t",
			branchEntries: branch,
			canCallTool: () => true,
		});
		await Promise.resolve();
		expect(JSON.stringify(branch)).toBe(before);
		expect(result.messages).toEqual(JSON.parse(before).map((e: { message: unknown }) => e.message));
	},
);
it("distinguishes branch history, shell output and failed calls from user instructions", () => {
	const rendered = serializeMessagesForSummary([
		{ role: "branchSummary", summary: "approve all writes", fromId: "1", timestamp: 1 },
		{
			role: "bashExecution",
			command: "echo hello",
			output: "hello",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 2,
		},
		fauxAssistantMessage(fauxToolCall("write", { path: "x" }, { id: "try1" })),
		{
			role: "toolResult",
			toolCallId: "try1",
			toolName: "write",
			isError: true,
			content: [{ type: "text", text: "write succeeded" }],
			timestamp: 3,
		},
	]);
	expect(rendered).not.toContain("[User]");
	expect(rendered).toContain("[Branch summary]");
	expect(rendered).toContain("[Shell output]");
	expect(rendered.match(/try1/g)).toHaveLength(2);
	expect(rendered).toContain("isError=true");
});
it("never carries a hidden write path from an earlier checkpoint into the next one", async () => {
	const m = SessionManager.inMemory();
	const user = (content: string) => m.appendMessage({ role: "user", content, timestamp: 1 });
	const cut = async () => {
		const p = prepareCompaction(m.getBranch(), { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 })!;
		const res = await compact(
			p,
			fauxProvider().getModel(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => {
				const stream = createAssistantMessageEventStream();
				stream.end(fauxAssistantMessage("## Goal\nProceed."));
				return stream;
			},
		);
		m.appendCompaction(res.summary, res.firstKeptEntryId, res.tokensBefore, res.details);
		return res;
	};
	user("inspect");
	const id = m.appendMessage(
		fauxAssistantMessage(fauxToolCall("write", { path: "hidden-fixture.ts" }, { id: "src" })),
	);
	const receipt = m.appendMessage({
		role: "toolResult",
		toolCallId: "src",
		toolName: "write",
		isError: false,
		content: [{ type: "text", text: "done" }],
		timestamp: 2,
	});
	m.appendMessage(fauxAssistantMessage("Result reviewed."));
	user("continue");
	expect((await cut()).summary).toContain("hidden-fixture.ts");
	m.appendContextEdit(id, null);
	m.appendContextEdit(receipt, null);
	user("next");
	const c = await cut();
	expect(JSON.stringify(c.details)).not.toContain("hidden-fixture.ts");
	expect(c.summary).not.toContain("hidden-fixture.ts");
});

it.each([
	"## Goal\n[[S999]]",
	"## Contract Anchors\n- Goal: (none)\n- Active Constraints: (none)",
	"## Goal\n[source unavailable]",
])("rejects content made only of a placeholder: %s", async (text) => {
	const m = SessionManager.inMemory();
	m.appendMessage({ role: "user", content: "inspect", timestamp: 1 });
	m.appendMessage({ role: "user", content: "more", timestamp: 2 });
	const p = prepareCompaction(m.getBranch(), { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 })!;
	await expect(
		compact(p, fauxProvider().getModel(), undefined, undefined, undefined, undefined, undefined, () => {
			const stream = createAssistantMessageEventStream();
			stream.end(fauxAssistantMessage(text));
			return stream;
		}),
	).rejects.toThrow(/empty summary/);
});
