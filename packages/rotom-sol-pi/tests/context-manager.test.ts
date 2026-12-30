import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createObservationPackExtension } from "../src/sol-pi/extensions/observation-pack/index.ts";
import { offloadRecords } from "../src/sol-pi/extensions/observation-pack/offload.ts";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { FakePi, FakeSessionManager, fakeContext } from "./helpers.ts";
import {
	captureConsoleErrors, observationId, observationObjectsDirectory, observationPath, recallPage, resultText, roots,
	SESSION_ID, sessionRoot, toolResult,
} from "./observation-pack-fixture.ts";

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function setup(sizes: number[], tool = "read", activeTools = ["read", "obs_recall"]) {
	const dir = await sessionRoot();
	const manager = new FakeSessionManager([], SESSION_ID, dir);
	const ctx = fakeContext(manager, {
		getContextUsage: () => ({ contextWindow: 8000, tokens: 7300, percent: 91.25, usageTokens: 7300, trailingTokens: 0 }),
		getSystemPrompt: () => "s".repeat(4000),
	});
	const pi = Object.assign(new FakePi(manager), { getActiveTools: () => activeTools });
	createObservationPackExtension({ compactionOffload: true })(pi.asExtensionApi());
	await pi.emit("session_start", {}, ctx);
	const results = sizes.map((bytes, index) => toolResult((index ? "M" : "L").repeat(bytes),
		{ toolCallId: "tool" + index, toolName: tool }));
	const messages: AgentMessage[] = [{ role: "user", content: "inspect", timestamp: 0 }];
	for (const result of results) messages.push(
		fauxAssistantMessage(fauxToolCall(tool, { path: result.toolCallId }, { id: result.toolCallId }), { stopReason: "toolUse" }),
		result,
	);
	messages.push(fauxAssistantMessage("done"), { role: "user", content: "next", timestamp: 3 }, fauxAssistantMessage("ack"));
	for (const message of messages) manager.appendMessage(message);
	const event = { type: "session_before_compact", reason: "threshold", preparation: {
		messagesToSummarize: messages.slice(0, -2), turnPrefixMessages: [],
		tokensBefore: 7300, settings: { reserveTokens: 1000 },
	} };
	const render = () => pi.emitContext(messages, ctx);
	const check = () => pi.emit("session_before_compact", event, ctx);
	const ledger = () => readFile(join(runtimeRoot(ctx), "observation-pack/ledger.jsonl"), "utf8");
	const readAll = async (id: string) => {
		let offset = 0;
		let text = "";
		for (;;) {
			const page = await recallPage(pi, id, offset, ctx);
			text += resultText(page).split("\n").slice(2).join("\n");
			expect(page.details.nextOffset).toBeGreaterThan(offset);
			if (page.details.eof) return text;
			offset = page.details.nextOffset;
		}
	};
	return { pi, manager, ctx, dir, results, messages, event, render, check, ledger, readAll };
}

const mixed = [48 * 1024, 8192, 8192, 8192];
const medium = mixed.slice(1);
const outputs = (messages: AgentMessage[]) => messages.filter(m => m.role === "toolResult").map(resultText);

describe("one context view for pack and offload", () => {
	it("bases savings on the displayed request, keeps original history and restores every page", async () => {
		const f = await setup(mixed);
		const original = structuredClone(f.messages);
		const visible = await f.render();
		expect(outputs(visible)[0]).toContain("retrieve: call obs_recall");
		expect(await f.check()).toEqual({ cancel: true });
		const [record] = offloadRecords(f.manager.getBranch());
		expect(record!.toolCallIds).toEqual(["tool1", "tool2", "tool3"]);
		const next = await f.render();
		const size = (messages: AgentMessage[]) => messages.reduce((sum, m) => sum + estimateTokens(m), 1000);
		expect(record!.estimatedTokensAfter).toBeCloseTo(7300 * size(next) / size(visible));
		expect(record!.estimatedTokensAfter).toBeLessThanOrEqual(4200);
		for (const [i, text] of outputs(next).entries()) {
			const id = observationId(f.results[i]!);
			expect(text).toContain(id);
			expect(await f.readAll(id)).toBe(resultText(f.results[i]!));
		}
		expect(f.messages).toEqual(original);
	});

	it("never points to an excluded tool or defers based on unavailable recall", async () => {
		const f = await setup(mixed, "read", ["read", "codemode"]);
		expect(outputs(await f.render())[0]).toHaveLength(mixed[0]!);
		const g = await setup(medium, "read", ["read"]);
		expect(await g.check()).toBeUndefined();
		expect(offloadRecords(g.manager.getBranch())).toHaveLength(0);
	});

	it("preserves context_recall output instead of re-archiving retrieved history", async () => {
		const f = await setup([11800], "context_recall");
		expect(outputs(await f.render())[0]).toHaveLength(11800);
		await expect(readdir(observationObjectsDirectory(f.dir))).rejects.toMatchObject({ code: "ENOENT" });
		const g = await setup(medium, "context_recall");
		expect(await g.check()).toBeUndefined();
		expect(offloadRecords(g.manager.getBranch())).toHaveLength(0);
	});

	it("does not emit a projection ledger row when estimating already-offloaded history", async () => {
		const f = await setup(medium);
		expect(await f.check()).toEqual({ cancel: true });
		await f.render();
		const extra = toolResult("x".repeat(2048), { toolCallId: "tool-extra" });
		f.manager.appendMessage(fauxAssistantMessage("fresh usage"));
		f.manager.appendMessage(extra);
		f.event.preparation.messagesToSummarize.push(extra);
		const before = await f.ledger();
		await f.check();
		expect((await f.ledger()).slice(before.length)).not.toContain("offload_placeholder");
	});

	it.each(["missing", "corrupt"])("keeps original after a confirmed object's bytes become %s", async (kind) => {
		const f = await setup(medium);
		expect(await f.check()).toEqual({ cancel: true });
		expect(outputs(await f.render())[0]).toContain("offloaded before compaction");
		const path = observationPath(f.dir, observationId(f.results[0]!));
		if (kind === "missing") await rm(path);
		else await writeFile(path, "z".repeat(medium[0]!));
		captureConsoleErrors();
		expect(outputs(await f.render())[0]).toHaveLength(medium[0]!);
		expect(outputs(predicted(f))[0]).toHaveLength(medium[0]!);
		expect(await f.check()).toBeUndefined();
	});
});

type Scenario = Awaited<ReturnType<typeof setup>>;
function predicted(f: Scenario, messages = f.messages): AgentMessage[] {
	const [predict] = f.pi.handlers.get("session_compaction_projection") ?? [];
	expect(predict).toBeDefined();
	const branch = f.manager.getBranch();
	const view = predict!({
		type: "session_compaction_projection", messages,
		branchEntries: branch.flatMap(e => e.type === "message" && e.message.role === "toolResult"
			? [{ type: "message", id: e.id, message: { role: "toolResult", toolCallId: e.message.toolCallId } }] : []),
		getCustomEntries: (type: string) => branch.filter(e => e.type === "custom" && e.customType === type),
		sessionId: f.manager.getSessionId(), canCallTool: (name: string) => f.pi.getActiveTools().includes(name),
	}, f.ctx);
	expect(view).not.toBeInstanceOf(Promise);
	return (view as AgentMessage[] | undefined) ?? messages;
}

type Commit = (snapshot: {
	usageEntryId?: string | null;
	messages: AgentMessage[];
	contextWindow: number;
	canCallTool(name: string): boolean;
	isCurrent(): boolean;
}) => Promise<{ estimatedTokensAfter: number; entryId: string } | undefined>;

async function prepareCommit(f: Scenario, signal?: AbortSignal) {
	let commit: Commit | undefined;
	const onBefore = await f.pi.emit("session_before_compact", {
		...f.event,
		signal,
		deferOffload: (callback: Commit) => { commit = callback; },
	}, f.ctx);
	expect(onBefore).toBeUndefined();
	expect(commit).toBeTypeOf("function");
	return (current = true, available = true, usageEntryId?: string | null) => commit!({
		usageEntryId, messages: predicted(f), contextWindow: 8000, isCurrent: () => current, canCallTool: () => available,
	});
}

describe("Rotom projection and deferred commit protocol", () => {
	it("a synchronous preview never writes observations, consumes sends or mutates its input", async () => {
		const f = await setup([49152]);
		// Before two provider requests carry this result, even a long series of previews must leave it alone.
		const fresh = f.messages.slice(0, 3);
		const raw = structuredClone(fresh);
		for (let n = 0; n < 5; n++) expect(predicted(f, fresh)).toEqual(raw);
		expect(await readdir(f.dir)).toEqual([]);
		expect(await f.pi.emitContext(fresh, f.ctx)).toEqual(raw);
		const ledger = await f.ledger();
		for (let n = 0; n < 5; n++) expect(predicted(f, fresh)).toEqual(raw);
		expect(await f.ledger()).toEqual(ledger);
		expect(await f.pi.emitContext(fresh, f.ctx)).toEqual(raw);
		const preview = predicted(f, fresh);
		expect(outputs(preview)[0]).toContain("obs_recall");
		expect(await f.pi.emitContext(fresh, f.ctx)).toEqual(preview);
		expect(fresh).toEqual(raw);
	});

	it("waits for the default threshold path and returns only a verified on-branch receipt", async () => {
		const f = await setup(mixed);
		const rendered = await f.render();
		expect(predicted(f)).toEqual(rendered);
		const ledger = await f.ledger();
		const commit = await prepareCommit(f);
		expect(offloadRecords(f.manager.getBranch())).toHaveLength(0);
		expect(await f.ledger()).toBe(ledger);
		const result = await commit();
		const [record] = offloadRecords(f.manager.getBranch());
		expect(result).toEqual({ estimatedTokensAfter: record!.estimatedTokensAfter, entryId: f.manager.getLeafId() });
		expect(await prepareCommit(f).then(apply => apply())).toEqual(result);
		expect(offloadRecords(f.manager.getBranch())).toHaveLength(1);
		expect(predicted(f)).toEqual(await f.render());
	});

	it.each(["changed branch", "user abort", "recall removed"])("does not defer after %s", async kind => {
		const f = await setup(medium);
		const controller = new AbortController();
		const commit = await prepareCommit(f, controller.signal);
		if (kind === "user abort") controller.abort();
		expect(await commit(kind !== "changed branch", kind !== "recall removed")).toBeUndefined();
		expect(offloadRecords(f.manager.getBranch())).toHaveLength(0);
	});

	it("does not turn a nested recall into another object", async () => {
		const f = await setup([11800], "codemode");
		f.results[0]!.nestedCalls = {
			calls: [{ id: "tool0/1", name: "obs_recall", arguments: {}, status: "ok" }],
			complete: true,
		};
		expect(await f.render()).toEqual(f.messages);
		await expect(readdir(observationObjectsDirectory(f.dir))).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("single factor display strategies", () => {
	it("B fixes first presentation for verbose logs, while retaining source and failed commands", async () => {
		vi.stubEnv("ROTOM_EVAL_OBSERVATION_STRATEGY", "B");
		const f = await setup([49152], "bash");
		const log = "INFO success\n".repeat(1000);
		f.results[0]!.content = [{ type: "text", text: log }];
		const projected = await f.pi.emitContext(f.results, f.ctx);
		expect(outputs(projected)[0]).toContain("retrieve: call obs_recall");
		expect(outputs(projected)[0]).not.toContain("first 2 provider requests");
		expect(await f.readAll(observationId(f.results[0]!))).toBe(log);
		for (let n = 0; n < 3; n++) expect(await f.pi.emitContext(f.results, f.ctx)).toEqual(projected);
		for (const message of [
			toolResult(log, { toolName: "read" }),
			toolResult(log, { toolName: "bash", isError: true }),
			toolResult("x".repeat(12000), { toolName: "bash" }),
		]) {
			for (let n = 0; n < 4; n++) expect(await f.pi.emitContext([message], f.ctx)).toEqual([message]);
		}
	});

	it("C leaves repeated sends stable and folds large and medium outputs into one threshold offload", async () => {
		vi.stubEnv("ROTOM_EVAL_OBSERVATION_STRATEGY", "C");
		const f = await setup(mixed);
		for (let n = 0; n < 4; n++) expect(await f.render()).toEqual(f.messages);
		expect(await f.check()).toEqual({ cancel: true });
		const records = offloadRecords(f.manager.getBranch());
		expect(records).toHaveLength(1);
		expect(records[0]!.toolCallIds).toEqual(f.results.map(m => m.toolCallId));
		for (const [i, text] of outputs(await f.render()).entries()) {
			const id = observationId(f.results[i]!);
			expect(text).toContain(id);
			expect(await f.readAll(id)).toBe(resultText(f.results[i]!));
		}
	});
});

it("does not hide an otherwise packable result when the real Pi session excludes obs_recall", async () => {
	const { mkdir } = await import("node:fs/promises");
	const { fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");
	const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const { Type } = await import("typebox");
	const cwd = await sessionRoot();
	const agentDir = join(cwd, "agent");
	await mkdir(agentDir);
	const faux = fauxProvider({ provider: "excluded-faux", api: "excluded-faux", models: [{ id: "excluded" }] });
	const payload = "A".repeat(48 * 1024);
	const calls: string[][] = [];
	faux.setResponses(Array.from({ length: 4 }, (_, index) => (context: { messages: readonly AgentMessage[] }) => {
		calls.push(outputs([...context.messages]));
		return index === 3 ? fauxAssistantMessage("done") :
			fauxAssistantMessage(fauxToolCall("inspect", {}, { id: "call-" + index }), { stopReason: "toolUse" });
	}));
	const manager = SessionManager.create(cwd, join(cwd, "sessions"));
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const loader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [{ name: "exclusion", factory(pi) {
			pi.registerProvider(faux.provider);
			pi.registerTool({
				name: "inspect", label: "Inspect", description: "Inspect a source", parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: payload }], details: {} }),
			});
			createObservationPackExtension({ compactionOffload: true })(pi);
		} }],
	});
	await loader.reload();
	expect(loader.getExtensions().errors).toEqual([]);
	const { session } = await createAgentSession({
		cwd, agentDir, model: faux.getModel(), tools: ["inspect"], excludeTools: ["obs_recall"], thinkingLevel: "off",
		resourceLoader: loader, sessionManager: manager, settingsManager,
	});
	try {
		const errors: string[] = [];
		session.extensionRunner.onError(e => errors.push(e.error));
		await session.prompt("inspect three times", { expandPromptTemplates: false });
		expect(errors).toEqual([]);
		expect(session.getActiveToolNames()).not.toContain("obs_recall");
		expect(calls).toHaveLength(4);
		expect(calls.at(-1)![0]).toHaveLength(payload.length);
	} finally {
		session.dispose();
	}
});


it("measures the original multi-part result with the same estimator as the request", async () => {
	const f = await setup(medium);
	for (const m of f.results) {
		m.content = Array.from({ length: 500 }, () => ({ type: "text" as const, text: "x".repeat(12) }));
	}
	const size = (messages: AgentMessage[]) => messages.reduce((s, m) => s + estimateTokens(m), 1000);
	const before = await f.render();
	expect(await f.check()).toEqual({ cancel: true });
	const after = await f.render();
	expect(offloadRecords(f.manager.getBranch())[0]!.estimatedTokensAfter).toBeCloseTo(7300 * size(after) / size(before));
});

it("never defers with a stale receipt after a source is removed by context_edit", async () => {
	const f = await setup(medium);
	expect(await f.check()).toEqual({ cancel: true });
	const source = f.manager.getBranch().find(e => e.type === "message" && e.message === f.results[0])!;
	const id = "edit";
	f.manager.entries.push({
		type: "context_edit", id, parentId: f.manager.getLeafId(), timestamp: new Date().toISOString(),
		targetId: source.id, replacement: null,
	});
	f.manager.leafId = id;
	expect(await f.check()).toBeUndefined();
	expect(offloadRecords(f.manager.getBranch())).toHaveLength(1);
});

it("does not weaken storage validation when tools are removed between requests", async () => {
	const active = ["read", "obs_recall"];
	const f = await setup(medium, "read", active);
	expect(await f.check()).toEqual({ cancel: true });
	expect(outputs(await f.render())[0]).toContain("obs_recall");
	active.pop();
	expect(outputs(await f.render())).toEqual(f.results.map(resultText));
	expect(predicted(f)).toEqual(f.messages);
	expect(await f.check()).toBeUndefined();
});

it.each([false, true])("does not project an older call onto a repeated ID (compacted: %s)", async compacted => {
	const f = await setup(medium);
	expect(await f.check()).toEqual({ cancel: true });
	const first = structuredClone(f.results[0]!);
	const fresh = f.manager.appendMessage(fauxAssistantMessage(fauxToolCall("read", {}, { id: first.toolCallId })));
	if (compacted) {
		f.manager.entries.push({
			type: "compaction", id: "cut", timestamp: new Date().toISOString(), parentId: fresh,
			firstKeptEntryId: fresh, tokensBefore: 7300, summary: "old reads",
		});
		f.manager.leafId = "cut";
	}
	f.manager.appendMessage(first);
	const visible = compacted ? [first] : [f.results[0]!, first];
	expect(outputs(predicted(f, visible))).toEqual(visible.map(resultText));
	expect(outputs(await f.pi.emitContext(visible, f.ctx))).toEqual(visible.map(resultText));
});

it("a new branch does not inherit the pack send count of its sibling", async () => {
	const f = await setup([49152]);
	expect(outputs(await f.render())[0]).toContain("obs_recall");
	const sibling = structuredClone(f.results[0]!);
	f.manager.entries.splice(2);
	f.manager.leafId = f.manager.entries.at(-1)!.id;
	f.manager.appendMessage(sibling);
	expect(predicted(f, [sibling])).toEqual([sibling]);
	expect(await f.pi.emitContext([sibling], f.ctx)).toEqual([sibling]);
});

it("never treats the previous model's deferral as the new model's receipt", async () => {
	const f = await setup(medium);
	expect(await f.check()).toEqual({ cancel: true });
	f.manager.entries.push({
		type: "model_change", id: "other", timestamp: new Date().toISOString(),
		parentId: f.manager.getLeafId(), provider: "another", modelId: "different",
	});
	f.manager.leafId = "other";
	expect(await f.check()).toBeUndefined();
	expect(offloadRecords(f.manager.getBranch())).toHaveLength(1);
});

it("does not treat a copied receipt as a verified pointer on a fork", async () => {
	const f = await setup(medium);
	expect(await f.check()).toEqual({ cancel: true });
	expect(outputs(await f.render())[0]).toContain("obs_recall");
	f.manager.sessionId = "fork-no-objects";
	expect(predicted(f)).toEqual(f.messages);
});

it.each([null, "different"])("does not reuse stale estimates across a %s usage anchor", async usageEntryId => {
	const f = await setup(medium);
	expect(await f.check()).toEqual({ cancel: true });
	expect(await prepareCommit(f).then(commit => commit(true, true, usageEntryId))).toBeUndefined();
});

it("will not archive a repeated call ID even before a first threshold receipt", async () => {
	const f = await setup(medium);
	for (const m of f.results) m.toolCallId = "reused";
	expect(await f.check()).toBeUndefined();
	expect(offloadRecords(f.manager.getBranch())).toHaveLength(0);
});
