import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { buildSessionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { createObservationPackExtension } from "../src/sol-pi/extensions/observation-pack/index.ts";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { FakePi, FakeSessionManager, fakeContext } from "./helpers.ts";
import { captureConsoleErrors, observationId, observationPath, recallPage, resultText, roots,
	SESSION_ID, sessionRoot, toolResult } from "./observation-pack-fixture.ts";

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function open(manager: FakeSessionManager) {
	const ctx = fakeContext(manager, {
		getContextUsage: () => ({ contextWindow: 8000, tokens: 7300, percent: 91.25, usageTokens: 7300, trailingTokens: 0 }),
	});
	const pi = Object.assign(new FakePi(manager), { getActiveTools: () => ["read", "obs_recall"] });
	createObservationPackExtension({ compactionOffload: true })(pi.asExtensionApi());
	const render = (input: AgentMessage[]) => pi.emitContext(input, ctx);
	const preview = (messages: AgentMessage[], memoryOnly = false, canRecall = true) => {
		const invalidate = vi.fn();
		const [handler] = pi.handlers.get("session_compaction_projection")!;
		const projected = handler!({
			type: "session_compaction_projection",
			sessionId: manager.getSessionId(),
			branchEntries: manager.getBranch().flatMap((entry): unknown[] => {
				if (entry.type === "context_edit") return [{ type: entry.type, targetId: entry.targetId }];
				if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
				return [{ type: entry.type, id: entry.id, message: { role: "toolResult", toolCallId: entry.message.toolCallId } }];
			}),
			getCustomEntries: (type: string) => manager.getBranch().filter(e => e.type === "custom" && e.customType === type),
			messages, memoryOnly, canCallTool: () => canRecall, invalidateUsage: invalidate,
		}, ctx) as AgentMessage[];
		return { projected, invalidated: invalidate.mock.calls.length > 0 };
	};
	return { pi, ctx, render, preview, manager, ledger: join(runtimeRoot(ctx), "observation-pack", "ledger.jsonl") };
}

async function medium() {
	const dir = await sessionRoot();
	const f = open(new FakeSessionManager([], SESSION_ID, dir));
	const messages = Array.from({ length: 7 }, (_, i) =>
		toolResult("a".repeat(8192), { toolCallId: "r" + i, toolName: "read" }));
	for (const message of messages) f.manager.appendMessage(message);
	f.manager.appendMessage(fauxAssistantMessage("ok"));
	expect(await f.pi.emit("session_before_compact", {
		reason: "threshold",
		preparation: { messagesToSummarize: messages, turnPrefixMessages: [], tokensBefore: 7300, settings: { reserveTokens: 1000 } },
	}, f.ctx)).toEqual({ cancel: true });
	return { ...f, messages, first: observationPath(dir, observationId(messages[0]!)) };
}

it("trusts an actual commit and stable hot previews, including a normal append", async () => {
	const f = await medium();
	const preview = f.preview(f.messages);
	expect(preview.invalidated).toBe(false);
	expect(resultText(preview.projected[0]!)).toContain("obs_recall");
	expect(await f.render(f.messages)).toEqual(preview.projected);
	const ledger = await readFile(f.ledger, "utf8");
	const appended: AgentMessage[] = [...f.messages, { role: "user", content: "continue", timestamp: 2 }];
	expect(f.preview(appended)).toEqual({ projected: [...preview.projected, appended.at(-1)], invalidated: false });
	expect(await readFile(f.ledger, "utf8")).toBe(ledger);
});

it.each(["fork", "reopen"])("a %s cannot trust usage backed by unverified short pointers", async kind => {
	const f = await medium();
	await f.render(f.messages);
	if (kind === "fork") f.manager.sessionId = "another-session";
	const session = kind === "fork" ? f : open(f.manager);
	expect(session.preview(f.messages)).toEqual({ projected: f.messages, invalidated: true });
	if (kind === "reopen") {
		const verified = await session.render(f.messages);
		expect(session.preview(f.messages)).toEqual({ projected: verified, invalidated: false });
	}
});

it.each(["missing", "same-size overwrite"])("invalidates previous usage before rendering after %s", async kind => {
	const f = await medium();
	const previous = await f.render(f.messages);
	if (kind === "missing") await rm(f.first);
	else await writeFile(f.first, "b".repeat(8192));
	const ledger = await readFile(f.ledger, "utf8");
	const expected = [f.messages[0], ...previous.slice(1)];
	expect(f.preview(f.messages)).toEqual({ projected: expected, invalidated: true });
	expect(await readFile(f.ledger, "utf8")).toBe(ledger);
	captureConsoleErrors();
	expect(await f.render(f.messages)).toEqual(expected);
	if (kind === "missing") await expect(readFile(f.first)).rejects.toMatchObject({ code: "ENOENT" });
});

it("tracks a recalled page by its source file, without invalidating ordinary full sends", async () => {
	const dir = await sessionRoot();
	const f = open(new FakeSessionManager([], SESSION_ID, dir));
	const source = toolResult("q".repeat(40000));
	f.manager.appendMessage(source);
	await f.render([source]);
	const id = observationId(source);
	const page = await recallPage(f.pi, id, 512, f.ctx);
	f.manager.appendMessage(page);
	for (let i = 0; i < 2; i++) {
		expect(f.preview([page])).toEqual({ projected: [page], invalidated: false });
		expect(await f.render([page])).toEqual([page]);
	}
	const sent = await f.render([page]);
	expect(resultText(sent[0]!)).toContain("recalled page replaced");
	expect(f.preview([page])).toEqual({ projected: sent, invalidated: false });
	await rm(observationPath(dir, id));
	expect(f.preview([page])).toEqual({ projected: [page], invalidated: true });
});

it("a failed ledger cannot turn a valid pack pointer back into a full result", async () => {
	const dir = await sessionRoot();
	const f = open(new FakeSessionManager([], SESSION_ID, dir));
	const source = toolResult("q".repeat(40000));
	f.manager.appendMessage(source);
	for (let i = 0; i < 2; i++) {
		expect(f.preview([source])).toEqual({ projected: [source], invalidated: false });
		expect(await f.render([source])).toEqual([source]);
	}
	const sent = await f.render([source]);
	expect(resultText(sent[0]!)).toContain("obs_recall");
	await rm(f.ledger);
	await mkdir(f.ledger);
	captureConsoleErrors();
	expect(f.preview([source])).toEqual({ projected: sent, invalidated: false });
	expect(await f.render([source])).toEqual(sent);
});

it.each(["another page changed", "source hidden", "range mismatch"])(
	"keeps the original recall page when %s", async kind => {
		const dir = await sessionRoot();
		const f = open(new FakeSessionManager([], SESSION_ID, dir));
		const source = toolResult("x".repeat(48000));
		const entryId = f.manager.appendMessage(source);
		await f.render([source]);
		const id = observationId(source);
		const page = await recallPage(f.pi, id, 0, f.ctx);
		f.manager.appendMessage(page);
		for (let i = 0; i < 2; i++) await f.render([page]);
		expect(resultText((await f.render([page]))[0]!)).toContain("recalled page replaced");
		if (kind === "another page changed") await writeFile(observationPath(dir, id), "x".repeat(47999) + "!");
		if (kind === "source hidden") {
			f.manager.entries.push({
				type: "context_edit", id: "edited", parentId: f.manager.getLeafId(), timestamp: new Date().toISOString(),
				targetId: entryId, replacement: null,
			});
		}
		if (kind === "range mismatch") page.details = { ...page.details, nextOffset: page.details.nextOffset + 1 };
		captureConsoleErrors();
		expect(await f.render([page])).toEqual([page]);
	},
);

it("does not re-create a previously packed archive after removal", async () => {
	const dir = await sessionRoot();
	const f = open(new FakeSessionManager([], SESSION_ID, dir));
	const source = toolResult("p".repeat(50000));
	f.manager.appendMessage(source);
	for (let i = 0; i < 3; i++) await f.render([source]);
	const path = observationPath(dir, observationId(source));
	await rm(path);
	captureConsoleErrors();
	expect(f.preview([source])).toEqual({ projected: [source], invalidated: true });
	expect(await f.render([source])).toEqual([source]);
	await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("a background preview only sees previously verified receipts, not file-system changes", async () => {
	const f = await medium();
	const warm = f.preview(f.messages);
	expect(warm.invalidated).toBe(false);
	await rm(f.first);
	const ledgerBefore = await readFile(f.ledger, "utf8");
	const cold = open(f.manager);
	expect(cold.preview(f.messages, true)).toEqual({ projected: f.messages, invalidated: true });
	expect(f.preview(f.messages, true)).toEqual(warm);
	// The foreground check must still notice the missing file. An intervening
	// memory-only forecast must not have created, verified, or counted anything.
	expect(f.preview(f.messages).invalidated).toBe(true);
	expect(await readFile(f.ledger, "utf8")).toBe(ledgerBefore);
	await expect(readFile(f.first)).rejects.toMatchObject({ code: "ENOENT" });
});

it("an archived result expands when its call ID becomes ambiguous or recall is unavailable", async () => {
	const f = await medium();
	const previous = await f.render(f.messages);
	expect(f.preview(f.messages, false, false)).toEqual({ projected: f.messages, invalidated: true });
	const additional = structuredClone(f.messages[0]!);
	f.manager.appendMessage(additional);
	expect(f.preview([...f.messages, additional])).toEqual({
		projected: [f.messages[0], ...previous.slice(1), additional], invalidated: true,
	});
});

function replaceText(manager: FakeSessionManager, targetId: string, text: string) {
	const id = "edit-" + targetId;
	manager.entries.push({
		type: "context_edit", id, parentId: manager.getLeafId(), timestamp: new Date().toISOString(),
		targetId, replacement: { content: [{ type: "text", text }] },
	});
	manager.leafId = id;
}

it.each(["A", "B", "C"])("strategy %s never archives a projected replacement as retrievable history", async strategy => {
	vi.stubEnv("ROTOM_EVAL_OBSERVATION_STRATEGY", strategy);
	const dir = await sessionRoot();
	const f = open(new FakeSessionManager([], SESSION_ID, dir));
	const original = toolResult("private prior value");
	const entryId = f.manager.appendMessage(original);
	const replacement = "INFO replacement visible\n".repeat(1000);
	replaceText(f.manager, entryId, replacement);
	for (let i = 0; i < 3; i++) f.manager.appendMessage(fauxAssistantMessage("after edit"));
	const messages = buildSessionContext(f.manager.getBranch()).messages;
	expect(resultText(messages[0]!)).toBe(replacement);
	for (const session of [f, open(f.manager)]) {
		expect(await session.render(messages)).toEqual(messages);
		expect(session.preview(messages).projected).toEqual(messages);
		expect(session.preview(messages, true).projected).toEqual(messages);
		expect(await session.pi.emit("session_before_compact", {
			reason: "threshold",
			preparation: { messagesToSummarize: messages, turnPrefixMessages: [], tokensBefore: 7300, settings: { reserveTokens: 1000 } },
		}, session.ctx)).toBeUndefined();
	}
	await expect(readFile(observationPath(dir, observationId(toolResult(replacement))))).rejects.toMatchObject({ code: "ENOENT" });
});

it("a byte-identical replacement revokes an earlier pointer even on a hot branch", async () => {
	const f = await medium();
	const source = f.manager.getBranch().find(e => e.type === "message" && e.message === f.messages[0])!;
	const shown = await f.render(f.messages);
	replaceText(f.manager, source.id, resultText(f.messages[0]!));
	const expected = [f.messages[0], ...shown.slice(1)];
	expect(f.preview(f.messages)).toEqual({ projected: expected, invalidated: true });
	expect(await f.render(f.messages)).toEqual(expected);
});

it("threshold offload skips only edited sources and still archives unaffected results", async () => {
	const dir = await sessionRoot();
	const f = open(new FakeSessionManager([], SESSION_ID, dir));
	for (let i = 0; i < 7; i++) {
		const id = f.manager.appendMessage(toolResult("o".repeat(8192), { toolCallId: "r" + i }));
		if (!i) replaceText(f.manager, id, "x".repeat(8192));
	}
	f.manager.appendMessage(fauxAssistantMessage("receipt"));
	const messages = buildSessionContext(f.manager.getBranch()).messages;
	expect(resultText(messages[0]!)).toBe("x".repeat(8192));
	expect(await f.pi.emit("session_before_compact", {
		reason: "threshold",
		preparation: { messagesToSummarize: messages, turnPrefixMessages: [], tokensBefore: 7300, settings: { reserveTokens: 1000 } },
	}, f.ctx)).toEqual({ cancel: true });
	const preview = f.preview(messages);
	expect(resultText(preview.projected[0]!)).toBe("x".repeat(8192));
	for (const shown of preview.projected.slice(1, 7)) expect(resultText(shown)).toContain("obs_recall");
	expect(await f.render(messages)).toEqual(preview.projected);
});
