import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compactionReport } from "../../../scripts/compaction-metrics.mjs";
import { summarizeTrace } from "./dashboard.mjs";
import { localTracePathForSessionFile } from "./trace-writer.ts";
import { extensionHarness, assistantMessage } from "./trace-test-fixtures.ts";

test("successful compactions receive monotonic sequences and link only the first subsequent turn", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-observability-compaction-link-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionFile = join(root, "session.jsonl");
	writeFileSync(sessionFile, "{\"type\":\"session\"}\n", { mode: 0o600 });
	const harness = extensionHarness();
	const ctx = {
		mode: "print",
		model: { provider: "test-provider", id: "test-model", api: "test-api" },
		thinkingLevel: "off",
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "compaction-link" },
		ui: { notify() {} },
	};
	await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	await harness.emit("before_agent_start", { type: "before_agent_start", prompt: "task", images: [], systemPrompt: "system", systemPromptOptions: { selectedTools: [] } }, ctx);
	await harness.emit("agent_start", { type: "agent_start" }, ctx);
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);
	await harness.emit("turn_end", { type: "turn_end", turnIndex: 0, message: assistantMessage("stop"), toolResults: [] }, ctx);
	for (const sequence of [1, 2]) {
		await harness.emit("session_before_compact", { type: "session_before_compact", reason: "manual", willRetry: false, preparation: { tokensBefore: 1_000 * sequence } }, ctx);
		await harness.emit("session_compact", { type: "session_compact", reason: "manual", willRetry: false, fromExtension: false, compactionEntry: {} }, ctx);
		await harness.emit("turn_start", { type: "turn_start", turnIndex: sequence }, ctx);
		await harness.emit("turn_end", { type: "turn_end", turnIndex: sequence, message: assistantMessage("stop"), toolResults: [] }, ctx);
	}
	await harness.emit("agent_end", { type: "agent_end", messages: [assistantMessage("stop")] }, ctx);
	await harness.emit("agent_settled", { type: "agent_settled" }, ctx);
	await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);

	const records = readFileSync(localTracePathForSessionFile(sessionFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const compactionStarts = records.filter((record) => record.kind === "span_start" && record.name === "pi.session.compaction");
	const compactionEnds = records.filter((record) => record.kind === "span_end" && record.name === "pi.session.compaction");
	const turnStarts = records.filter((record) => record.kind === "span_start" && record.name === "pi.agent.turn");
	assert.deepEqual(compactionStarts.map((record) => record.attributes["pi.compaction.sequence"]), [1, 2]);
	assert.deepEqual(compactionEnds.map((record) => record.attributes["pi.compaction.sequence"]), [1, 2]);
	assert.equal(turnStarts[0].attributes["pi.compaction.preceding_sequence"], undefined);
	assert.deepEqual(turnStarts.slice(1).map((record) => record.attributes["pi.compaction.preceding_sequence"]), [1, 2]);
});

test("background summary headers and diagnostics cannot replace the foreground request", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-observability-precompute-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionFile = join(root, "session.jsonl");
	writeFileSync(sessionFile, "{}\n", { mode: 0o600 });
	const harness = extensionHarness();
	const ctx = {
		mode: "print", model: { provider: "qoder", id: "test", api: "test" }, thinkingLevel: "off",
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "precompute" },
		ui: { notify() {} },
	};
	let background = false;
	await harness.emit("session_start", { reason: "startup" }, ctx);
	await harness.emit("session_compaction_precompute", { isBackgroundRequest: () => background }, ctx);
	await harness.emit("turn_start", { turnIndex: 0 }, ctx);
	await harness.emit("before_provider_headers", { headers: {} }, ctx);
	harness.emitMetadata({ "pi.ai.test_origin": "foreground" });
	background = true;
	await harness.emit("before_provider_headers", { headers: {} }, ctx);
	harness.emitMetadata({ "pi.ai.test_origin": "background" });
	await harness.emit("after_provider_response", { status: 529 }, ctx);
	background = false;
	await harness.emit("turn_end", { turnIndex: 0, message: assistantMessage("stop"), toolResults: [] }, ctx);
	await harness.emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 9000 } }, ctx);
	await harness.emit("session_compact", { reason: "threshold", compactionEntry: { details: { precomputed: true } } }, ctx);
	await harness.emit("session_shutdown", { reason: "quit" }, ctx);
	const ends = readFileSync(localTracePathForSessionFile(sessionFile), "utf8").trim().split("\n").map((line) => JSON.parse(line))
		.filter((record) => record.kind === "span_end");
	assert.equal(ends.find((record) => record.name === "pi.session.compaction").attributes["pi.compaction.precomputed"], true);
	const requests = ends.filter((record) => record.name === "pi.ai.request");
	assert.deepEqual(requests.map((request) => request.attributes["pi.ai.test_origin"]), ["foreground"]);
	assert.equal(requests[0].attributes["pi.ai.http.time_to_response_ms"], undefined);
});

test("candidate lifecycle, wait vs lead, offload and partial usage survive trace flush without content", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-observability-candidates-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionFile = join(root, "session.jsonl");
	writeFileSync(sessionFile, "{}\n", { mode: 0o600 });
	const harness = extensionHarness();
	let leaf: any = { id: "before" };
	const ctx = {
		mode: "print", model: { provider: "test", id: "test" }, ui: { notify() {} },
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "test", getLeafEntry: () => leaf },
	};
	const emit = (event: string, data: unknown) => harness.emit(event, data, ctx);
	const begin = async () => {
		let report!: (update: any) => void;
		await emit("session_compaction_precompute", { isBackgroundRequest: () => false, observe: (fn: typeof report) => { report = fn; } });
		report({ phase: "start", tokensBefore: 8000, model: "test", provider: "test" });
		report({ phase: "request" });
		return report;
	};
	const threshold = () => emit("session_before_compact", { reason: "threshold", preparation: { tokensBefore: 9000 }, branchEntries: [leaf] });
	await emit("session_start", { reason: "startup" });
	for (const ready of [true, false]) {
		const report = await begin();
		report({ phase: "request" });
		for (const totalTokens of [42, 100]) report({ phase: "usage", totalTokens, text: "PRIVATE" });
		if (ready) report({ phase: "ready" });
		await threshold();
		report({ phase: "take" });
		if (!ready) report({ phase: "ready" });
		report({ phase: "end", reason: "selected" });
		await emit("session_compact", { reason: "threshold", estimatedTokensAfter: 3210, compactionEntry: { details: { precomputed: true } } });
	}
	const discarded = await begin();
	discarded({ phase: "usage", totalTokens: 17 });
	discarded({ phase: "end", reason: "model" });
	const deferred = await begin();
	discarded({ phase: "usage", totalTokens: 900 });
	await threshold();
	leaf = { id: "new", parentId: "before", type: "custom", customType: "sol-pi-compaction-offload",
		data: { version: 1, estimatedTokensBefore: 9000, estimatedTokensAfter: 4100, toolCallIds: ["PRIVATE"] } };
	const offload = leaf;
	leaf = { id: "usage", type: "usage", parentId: "new" };
	Object.assign(ctx.sessionManager, { getEntry: (id: string) => id === "new" ? offload : undefined });
	await emit("session_compact_failed", { reason: "threshold", aborted: true });
	deferred({ phase: "end", reason: "cancelled" });
	await threshold();
	await emit("session_compact_failed", { reason: "threshold", aborted: true });
	const rejected = await begin();
	rejected({ phase: "ready" });
	await threshold();
	rejected({ phase: "take" });
	rejected({ phase: "end", reason: "selected" });
	await emit("session_compact_failed", { reason: "threshold", aborted: true });
	const errored = await begin();
	await threshold();
	errored({ phase: "take" });
	errored({ phase: "usage", totalTokens: 0 }); // Pi's default on provider failure, not a usage receipt.
	errored({ phase: "end", reason: "error" });
	await emit("session_compact", { reason: "threshold", estimatedTokensAfter: 4312, compactionEntry: {} });
	const pending = await begin();
	pending({ phase: "request" });
	pending({ phase: "usage", totalTokens: 20 });
	await threshold();
	pending({ phase: "take" });
	await emit("session_shutdown", { reason: "quit" });
	const text = readFileSync(localTracePathForSessionFile(sessionFile), "utf8");
	assert.doesNotMatch(text, /PRIVATE/);
	const records = text.trim().split("\n").map((line) => JSON.parse(line));
	const ends = (name: string) => records.filter((r) => r.name === name && r.kind === "span_end").map((r) => r.attributes);
	const candidates = ends("pi.session.compaction.precompute");
	assert.deepEqual(candidates.map((a) => a["pi.compaction.outcome"]), ["applied", "applied", "model", "offload", "not_committed", "error", "shutdown"]);
	assert.deepEqual(candidates.map((a) => a["pi.compaction.reported_tokens"]), [142, 142, 17, undefined, undefined, undefined, 20]);
	assert.deepEqual(candidates.map((a) => a["pi.compaction.usage_complete"]), [true, true, true, false, false, false, false]);
	const compactions = ends("pi.session.compaction");
	assert.equal(compactions[0]["pi.compaction.wait_ms"], 0);
	assert.ok(compactions[0]["pi.compaction.lead_ms"] > 0);
	assert.equal(compactions[1]["pi.compaction.lead_ms"], 0);
	assert.ok(compactions[1]["pi.compaction.wait_ms"] > 0);
	assert.equal(compactions[1]["pi.compaction.estimated_tokens_after"], 3210);
	assert.equal(compactions[2]["pi.compaction.offload_deferred"], true);
	assert.equal(compactions[2]["pi.compaction.estimated_tokens_after"], 4100);
	assert.equal(compactions[3]["pi.compaction.offload_deferred"], undefined);
	assert.equal(compactions[5]["pi.compaction.precomputed"], false);
	assert.ok(compactions[5]["pi.compaction.wait_ms"] >= 0);
	assert.equal(compactions[5]["pi.compaction.lead_ms"], undefined);
	const background = records.filter((r) => r.name === "pi.session.compaction.precompute" && r.kind === "span_end");
	assert.equal(compactions[5]["pi.compaction.precompute_span_id"], background[5].spanId);
	assert.equal(background[5].attributes["pi.compaction.sequence"], compactions[5]["pi.compaction.sequence"]);
	assert.equal(background[5].attributes["pi.compaction.usage_reports"], 0);
	assert.equal(background[5].status, "error");
	assert.ok(compactions.at(-1)["pi.compaction.wait_ms"] >= 0);
	assert.equal(compactions.at(-1)["pi.compaction.lead_ms"], undefined);
	assert.equal(ends("pi.ai.request").length, 0);
	const trace = { records, partial: false, parseErrors: 0 };
	const report = compactionReport(trace);
	assert.equal(report.observedOffloads, 1);
	assert.equal(report.discarded, 5);
	assert.equal(report.discardedReportedTokens, 37);
	assert.equal(report.discardedIncompleteUsage, 4);
	assert.equal(report.checks[2].status, "offload");
	assert.equal(report.checks[2].tokensBefore, 9000);
	assert.equal(report.checks[2].candidateId, report.candidates[3].id);
	assert.equal(report.candidates[3].tokensBefore, 8000);
	const page = compactionReport({ ...trace, records: [background[5]], partial: true });
	assert.equal(page.partial, true);
	assert.equal(page.candidates[0].tokensBefore, null);
	assert.equal(page.discardedReportedTokens, null);
	const summary = summarizeTrace(root, localTracePathForSessionFile(sessionFile), trace);
	assert.equal(summary.compactionCount, compactions.length);
	assert.equal(summary.providerCount, 0);
	assert.equal(summary.totalTokens, 0);
	assert.equal(summary.staleOpenCount, 0);
});

test("parallel compaction requests share one request span and report per-summary timing", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-observability-parallel-compaction-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionFile = join(root, "session.jsonl");
	writeFileSync(sessionFile, "{}\n", { mode: 0o600 });
	const harness = extensionHarness();
	const ctx = {
		mode: "print",
		model: { provider: "test", id: "test", api: "test" },
		thinkingLevel: "off",
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "parallel-compaction" },
		ui: { notify() {} },
	};
	await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	await harness.emit("session_before_compact", { type: "session_before_compact", reason: "threshold", willRetry: false, preparation: { tokensBefore: 50_000 } }, ctx);
	// History and turn-prefix summaries start together; their responses cannot be told apart.
	await harness.emit("before_provider_headers", { type: "before_provider_headers", headers: {} }, ctx);
	await harness.emit("before_provider_headers", { type: "before_provider_headers", headers: {} }, ctx);
	await harness.emit("after_provider_response", { type: "after_provider_response", status: 529, headers: {} }, ctx);
	await harness.emit("after_provider_response", { type: "after_provider_response", status: 200, headers: {} }, ctx);
	await harness.emit("session_compact", {
		type: "session_compact",
		reason: "threshold",
		willRetry: false,
		fromExtension: false,
		compactionEntry: { usage: { input: 70, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 90, cost: { total: 0 } } },
		summaryCalls: [
			{ kind: "history", durationMs: 90_000, attempts: 2, firstThinkingMs: 4_000, firstTextMs: 60_000 },
			{ kind: "turn_prefix", durationMs: 30_000, attempts: 1, firstTextMs: 20_000 },
			{ kind: "other", durationMs: 1 },
		],
	}, ctx);
	await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	const ends = readFileSync(localTracePathForSessionFile(sessionFile), "utf8").trim().split("\n").map((line) => JSON.parse(line))
		.filter((record) => record.kind === "span_end");
	const requests = ends.filter((record) => record.name === "pi.ai.request");
	assert.equal(requests.length, 1, "one span covers the concurrent compaction requests");
	assert.equal(requests[0].status, "ok");
	assert.equal(requests[0].attributes["pi.ai.request.end_reason"], undefined, "a concurrent request is not superseded");
	assert.equal(requests[0].attributes["pi.ai.http.status_code"], 529, "a later 200 must not hide an error response");
	assert.equal(requests[0].attributes["pi.usage.output_tokens"], 20);
	const compaction = ends.find((record) => record.name === "pi.session.compaction");
	assert.deepEqual(Object.fromEntries(Object.entries(compaction.attributes).filter(([key]) => /request_starts|\.(history|turn_prefix|other)\./.test(key))), {
		"pi.compaction.request_starts": 2,
		"pi.compaction.history.ms": 90_000,
		"pi.compaction.history.attempts": 2,
		"pi.compaction.history.first_thinking_ms": 4_000,
		"pi.compaction.history.first_text_ms": 60_000,
		"pi.compaction.turn_prefix.ms": 30_000,
		"pi.compaction.turn_prefix.attempts": 1,
		"pi.compaction.turn_prefix.first_text_ms": 20_000,
	});
});
