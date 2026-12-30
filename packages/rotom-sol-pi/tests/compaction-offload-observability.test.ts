import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { createObservationPackExtension } from "../src/sol-pi/extensions/observation-pack/index.ts";
import * as ledgerApi from "../src/sol-pi/extensions/observation-pack/ledger.ts";
import { resultText } from "./observation-pack-fixture.ts";
import { offloadCandidate, offloadRecords } from "../src/sol-pi/extensions/observation-pack/offload.ts";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { estimateTokens } from "../src/sol-pi/extensions/observation-pack/observation.ts";
import { result } from "./compaction-offload-session.ts";
import { FakePi, FakeSessionManager, fakeContext } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function setup() {
	const root = await mkdtemp(join(tmpdir(), "sol-pi-offload-observability-"));
	roots.push(root);
	const manager = new FakeSessionManager([], "synthetic", root);
	manager.appendMessage(fauxAssistantMessage("usage anchor"));
	const pi = new FakePi(manager);
	const ledger = vi.fn(async (_entry: Record<string, unknown>) => {});
	const ctx = fakeContext(manager, { getContextUsage: () => ({ contextWindow: 4000, tokens: 4500, percent: 112.5, usageTokens: 4500, trailingTokens: 0 }) });
	vi.spyOn(ledgerApi, "createLedger").mockReturnValue(ledger);
	createObservationPackExtension({ compactionOffload: true })(pi.asExtensionApi());
	const messages = [result(8192, "a"), result(8192, "b")];
	for (const message of messages) manager.appendMessage(message);
	const event = { reason: "threshold", preparation: { messagesToSummarize: messages, turnPrefixMessages: [], tokensBefore: 4500, settings: { reserveTokens: 500 } } };
	return { root, manager, pi, ledger, ctx, messages, event };
}

it("TUI failure does not undo a confirmed defer or stale cancellation", async () => {
	const { pi, ctx, manager, ledger, event } = await setup();
	vi.spyOn(console, "error").mockImplementation(() => {});
	ctx.mode = "tui";
	const notify = vi.fn(() => { throw new Error("synthetic UI failure"); });
	ctx.ui = { notify } as unknown as ExtensionContext["ui"];
	expect(await pi.emit("session_before_compact", event, ctx)).toEqual({ cancel: true });
	expect(offloadRecords(manager.getBranch())).toHaveLength(1);
	expect(await pi.emit("session_before_compact", event, ctx)).toEqual({ cancel: true });
	expect(notify).toHaveBeenCalledTimes(1);
	expect(ledger.mock.calls.at(-1)![0].event).toBe("offload_defer_stale");
});

it("TUI formats the English offload estimate with grouped digits", async () => {
	const { pi, ctx, messages, event } = await setup();
	const notify = vi.fn();
	ctx.mode = "tui";
	ctx.ui = { notify, setStatus: vi.fn() } as unknown as ExtensionContext["ui"];
	expect(await pi.emit("session_before_compact", event, ctx)).toEqual({ cancel: true });
	// The existing TUI still displays chars/4 savings; only the defer decision is calibrated.
	const saved = messages.reduce((sum, message) => {
		const candidate = offloadCandidate(message, runtimeRoot(ctx))!;
		return sum + candidate.observation.tokens - estimateTokens(candidate.placeholder);
	}, 0);
	expect(notify.mock.calls[0]![0]).toContain(`compaction deferred, ~${saved.toLocaleString("en-US")} context tokens offloaded`);
	expect(notify.mock.calls[0]![0]).toMatch(/~\d,\d{3} context tokens/u);
});

it.each(["session_start", "session_tree"])("a lost object keeps the raw result before and after %s", async eventName => {
	const { pi, ctx, messages, event } = await setup();
	vi.spyOn(console, "error").mockImplementation(() => {});
	await pi.emit("session_before_compact", event, ctx);
	const message = messages[0]!;
	expect(resultText((await pi.emitContext([message], ctx))[0]!)).toContain("offloaded before compaction");
	await rm(offloadCandidate(message, runtimeRoot(ctx))!.observation.filePath);
	// A past successful projection does not establish that a later pointer is recoverable.
	expect(await pi.emitContext([message], ctx)).toEqual([message]);
	await pi.emit(eventName, {}, ctx);
	expect(await pi.emitContext([message], ctx)).toEqual([message]);
});

it("validates objects against the current runtime root", async () => {
	const { pi, ctx, manager, messages, event, root } = await setup();
	vi.spyOn(console, "error").mockImplementation(() => {});
	await pi.emit("session_before_compact", event, ctx);
	expect(resultText((await pi.emitContext(messages, ctx))[0]!)).toContain("offloaded before compaction");
	const otherCtx = fakeContext(new FakeSessionManager(manager.getBranch(), "other-session", root));
	expect(runtimeRoot(otherCtx)).not.toBe(runtimeRoot(ctx));
	expect(await pi.emitContext(messages, otherCtx)).toEqual(messages);
});

it("projection ledger failure does not hide a verified pointer", async () => {
	const { pi, ctx, ledger, messages, event } = await setup();
	vi.spyOn(console, "error").mockImplementation(() => {});
	await pi.emit("session_before_compact", event, ctx);
	ledger.mockRejectedValue(new Error("synthetic ledger failure"));
	expect(resultText((await pi.emitContext(messages, ctx))[0]!)).toContain("offloaded before compaction");
});
