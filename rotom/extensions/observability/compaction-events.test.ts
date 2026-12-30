import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import { compactionReport } from "../../../scripts/compaction-metrics.mjs";
import { extensionHarness, assistantMessage } from "./trace-test-fixtures.ts";
import { localTracePathForSessionFile } from "./trace-writer.ts";
import type { TraceRecord } from "./trace-schema.ts";

async function capture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "rotom-checkpoint-events-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "session.jsonl");
	const harness = extensionHarness();
	const manager = {
		getSessionFile: () => file,
		getSessionId: () => "fixture",
		getLeafEntry: t.mock.fn(() => ({
			id: "incidental", parentId: "anchor", type: "custom",
			customType: "sol-pi-compaction-offload", data: { version: 1, estimatedTokensAfter: 543 },
		})),
	};
	const ctx = { mode: "print", model: { provider: "test", id: "test" }, sessionManager: manager };
	const emit = (type: string, data: Record<string, unknown> = {}) => harness.emit(type, { type, ...data }, ctx);
	const start = () => emit("session_before_compact", {
		reason: "threshold", preparation: { tokensBefore: 7_300 }, branchEntries: [{ id: "anchor" }], deferOffload() {},
	});
	await emit("session_start", { reason: "startup" });
	return {
		harness, manager, emit, start,
		async finish(): Promise<TraceRecord[]> {
			await emit("session_shutdown", { reason: "quit" });
			const text = await readFile(localTracePathForSessionFile(file), "utf8");
			assert.doesNotMatch(text, /PRIVATE/);
			return text.trim().split("\n").map((line) => JSON.parse(line));
		},
	};
}

test("explicit deferral closes each check, deduplicates repeated records across reloads and never reports a checkpoint", async (t) => {
	const { emit, start, manager, finish } = await capture(t);
	let report!: (event: Record<string, unknown>) => void;
	await emit("session_compaction_precompute", { isBackgroundRequest: () => false, observe: (fn: typeof report) => { report = fn; } });
	report({ phase: "start", tokensBefore: 6_800, model: "test", provider: "test" });
	report({ phase: "request" });
	report({ phase: "usage", totalTokens: 501 });
	const defer = (entryId: string) => emit("session_compact_deferred", {
		reason: "threshold", entryId, tokensBefore: 7_300, estimatedTokensAfter: 1_327, extra: "PRIVATE",
	});
	await start();
	report({ phase: "end", reason: "offload" });
	await defer("PRIVATE-A");
	await defer("PRIVATE-A"); // Duplicate terminal notification without another check.
	await emit("turn_start", { turnIndex: 1 });
	await emit("turn_end", { turnIndex: 1, message: assistantMessage("stop") });
	await emit("session_start", { reason: "reload" });
	for (const id of ["PRIVATE-B", "PRIVATE-A"]) {
		await start();
		await defer(id);
	}

	const records = await finish();
	const turns = records.filter((r) => r.name === "pi.agent.turn" && r.kind === "span_start");
	assert.equal(turns[0].attributes?.["pi.compaction.preceding_sequence"], undefined);
	const ends = records.filter((r) => r.name === "pi.session.compaction" && r.kind === "span_end");
	assert.deepEqual(ends.map((r) => r.status), ["ok", "ok", "ok"]);
	assert.deepEqual(ends.map((r) => r.attributes?.["pi.compaction.outcome"]), ["deferred", "deferred", "deferred"]);
	assert.equal(manager.getLeafEntry.mock.callCount(), 0);
	const totals = compactionReport({ records, partial: false, parseErrors: 0 });
	assert.equal(totals.observedOffloads, 2);
	assert.deepEqual(totals.checks.map((row) => row.status), ["offload", "offload", "offload"]);
	assert.deepEqual(totals.checks.map((row) => row.outcome), ["deferred", "deferred", "deferred"]);
	assert.equal(totals.checks[0].estimatedTokensAfter, 1_327);
	assert.equal(totals.checks[0].tokensBefore, 7_300);
	assert.equal(totals.checks[0].candidateId, totals.candidates[0].id);
	assert.deepEqual(totals.candidates.map((row) => row.outcome), ["offload"]);
	assert.equal(totals.discardedReportedTokens, 501);
	assert.equal(totals.discardedIncompleteUsage, 0);
});

test("a legacy aborted offload remains separate from true cancellations without inventing missing receipts", () => {
	const records = [
		{ spanId: "1", attributes: { "pi.compaction.offload_deferred": true } },
		{ spanId: "2", attributes: { "pi.compaction.offload_deferred": true } },
		{ spanId: "3", attributes: {} },
	].map((r) => ({ ...r, status: "aborted", traceId: "t", name: "pi.session.compaction", kind: "span_end" }));
	const report = compactionReport({ records, partial: true, parseErrors: 1 });
	assert.equal(report.observedOffloads, 2);
	assert.deepEqual(report.checks.map((row) => row.status), ["offload", "offload", "aborted"]);
	assert.deepEqual(report.checks.map((row) => row.tokensBefore), [null, null, null]);
	assert.equal(report.partial, true);
	assert.equal(report.parseErrors, 1);
});

test("current runtimes never infer offload from an incidental branch entry on cancellation", async (t) => {
	const { emit, start, manager, finish } = await capture(t);
	for (const aborted of [true, false]) {
		await start();
		await emit("session_compact_failed", { reason: "threshold", aborted });
	}
	await start();
	await emit("session_compact", { reason: "threshold", compactionEntry: {} });
	const records = await finish();
	assert.equal(manager.getLeafEntry.mock.callCount(), 0);
	const ends = records.filter((r) => r.name === "pi.session.compaction" && r.kind === "span_end");
	assert.deepEqual(ends.map((r) => r.status), ["aborted", "error", "ok"]);
	assert.deepEqual(ends.map((r) => r.attributes?.["pi.compaction.outcome"]), ["cancelled", "failed", "compacted"]);
	assert.equal(compactionReport({ records, partial: false, parseErrors: 0 }).observedOffloads, 0);
});

test("strict first-token timing starts at the request and ignores empty, start and unrelated events", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const { emit, finish } = await capture(t);
	const delta = async (time: number, type: string, delta?: unknown) => {
		now = time;
		await emit("message_update", { assistantMessageEvent: { type, delta } });
	};
	await emit("turn_start", { turnIndex: 1 });
	await emit("before_provider_headers");
	now = 15;
	await emit("after_provider_response", { status: 200 });
	await delta(40, "thinking_start");
	await delta(50, "thinking_delta", "");
	await delta(60, "text_delta", { text: "PRIVATE" });
	await delta(70, "unknown_delta", "PRIVATE");
	await delta(90, "thinking_delta", "PRIVATE");
	await delta(100, "thinking_delta", "PRIVATE");
	await delta(340, "text_start");
	await delta(300, "text_delta", "  ");
	await delta(350, "text_delta", "PRIVATE");
	await delta(360, "text_delta", "PRIVATE");
	await emit("message_end", { message: assistantMessage() });
	for (const [time, type, value] of [[400, "toolcall_delta", "PRIVATE"], [500, "text_start", undefined], [600, "text_delta", "PRIVATE"]] as const) {
		now = time;
		await emit("before_provider_headers");
		await delta(time + 12, type, value);
		await emit("message_end", { message: assistantMessage() });
	}
	const records = await finish();
	const attrs = records.filter((r) => r.name === "pi.ai.request" && r.kind === "span_end").map((r) => r.attributes!);
	assert.equal(attrs[0]["pi.ai.http.time_to_response_ms"], 15);
	assert.equal(attrs[0]["pi.ai.stream.time_to_first_content_ms"], 40);
	assert.deepEqual(attrs.map((a) => a["pi.ai.stream.time_to_first_token_ms"]), [90, 12, undefined, 12]);
	assert.deepEqual(attrs.map((a) => a["pi.ai.stream.first_token_kind"]), ["thinking", "toolcall", undefined, "text"]);
	assert.deepEqual(attrs.map((a) => a["pi.ai.stream.time_to_first_text_ms"]), [350, undefined, undefined, 12]);
});

test("provider retries reset first-delta timing, and metadata cannot spoof locally observed timing", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const { emit, finish, harness } = await capture(t);
	await emit("turn_start", { turnIndex: 1 });
	await emit("before_provider_headers");
	now = 80;
	await emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "PRIVATE" } });
	now = 125;
	await emit("before_provider_headers");
	harness.emitMetadata({ "pi.ai.stream.time_to_first_token_ms": 1, "pi.ai.stream.first_token_kind": "forged" }, "test");
	now = 155;
	await emit("message_update", { assistantMessageEvent: { type: "toolcall_delta", delta: "PRIVATE" } });
	harness.emitMetadata({ "pi.ai.stream.time_to_first_text_ms": 2 }, "test");
	await emit("message_end", { message: assistantMessage() });
	const records = await finish();
	const attempts = records.filter((r) => r.name === "pi.ai.request" && r.kind === "span_end");
	assert.deepEqual(attempts.map((r) => r.status), ["unknown", "ok"]);
	assert.deepEqual(attempts.map((r) => r.attributes?.["pi.ai.stream.time_to_first_token_ms"]), [80, 30]);
	assert.deepEqual(attempts.map((r) => r.attributes?.["pi.ai.stream.first_token_kind"]), ["text", "toolcall"]);
	assert.deepEqual(attempts.map((r) => r.attributes?.["pi.ai.stream.time_to_first_text_ms"]), [80, undefined]);
});

test("summary timing preserves the legacy start and the final attempt's first nonempty delta separately", async (t) => {
	const { emit, start, finish } = await capture(t);
	await start();
	await emit("session_compact", {
		reason: "threshold", compactionEntry: { details: { precomputed: true } },
		summaryCalls: [
			{ kind: "history", firstTextMs: 10, firstTokenMs: 20, firstTokenKind: "text", firstVisibleTextMs: 20 },
			{ kind: "turn_prefix", firstThinkingMs: 42, firstTokenMs: 43, firstTokenKind: "thinking", firstVisibleTextMs: 125 },
		],
	});
	await start();
	await emit("session_compact", { reason: "threshold", compactionEntry: {}, summaryCalls: [
		{ kind: "history", firstTokenMs: -1, firstTokenKind: "PRIVATE", firstVisibleTextMs: NaN },
	] });
	const records = await finish();
	const [summary, bad] = records.filter((r) => r.name === "pi.session.compaction" && r.kind === "span_end").map((r) => r.attributes!);
	assert.equal(summary["pi.compaction.history.first_text_ms"], 10);
	assert.equal(summary["pi.compaction.history.first_token_ms"], 20);
	assert.equal(summary["pi.compaction.history.first_token_kind"], "text");
	assert.equal(summary["pi.compaction.turn_prefix.first_thinking_ms"], 42);
	assert.equal(summary["pi.compaction.turn_prefix.first_token_ms"], 43);
	assert.equal(summary["pi.compaction.turn_prefix.first_token_kind"], "thinking");
	assert.equal(summary["pi.compaction.turn_prefix.first_visible_text_ms"], 125);
	assert.equal(bad["pi.compaction.history.first_token_ms"], undefined);
	assert.equal(bad["pi.compaction.history.first_token_kind"], undefined);
	assert.equal(bad["pi.compaction.history.first_visible_text_ms"], undefined);
});
