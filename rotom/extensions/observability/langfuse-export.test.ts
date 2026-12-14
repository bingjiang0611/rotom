import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LOCAL_TRACE_SCHEMA_V1, type TraceRecord } from "./trace-schema.ts";
import { LangfuseExporterV1, langfuseConfigFromEnvironment } from "./langfuse-export.ts";
import { TraceFanoutV1, localTracePathForSessionFile, type TraceSinkV1 } from "./trace-writer.ts";
import { assistantMessage, extensionHarness } from "./trace-test-fixtures.ts";

const CONFIG = { baseUrl: "https://langfuse.test", publicKey: "pk-test", secretKey: "sk-test" };
const START = "2026-01-02T03:04:05.000Z";
const END = "2026-01-02T03:04:06.500Z";

function start(spanId: string, name: string, attributes: Record<string, unknown> = {}, parentSpanId?: string): TraceRecord {
	return {
		schema: LOCAL_TRACE_SCHEMA_V1,
		kind: "span_start",
		timestamp: START,
		traceId: "0".repeat(16) + "1".repeat(16),
		spanId,
		...(parentSpanId ? { parentSpanId } : {}),
		name,
		attributes: attributes as TraceRecord["attributes"],
	};
}

function end(spanId: string, name: string, status: TraceRecord["status"] = "ok", attributes: Record<string, unknown> = {}): TraceRecord {
	return {
		schema: LOCAL_TRACE_SCHEMA_V1,
		kind: "span_end",
		timestamp: END,
		traceId: "0".repeat(16) + "1".repeat(16),
		spanId,
		name,
		status,
		durationMs: 1_500,
		...(Object.keys(attributes).length ? { attributes: attributes as TraceRecord["attributes"] } : {}),
	};
}

function stubRequest(responses: Array<{ ok: boolean; status: number } | Error> = []) {
	const calls: Array<{ url: string; init: Record<string, any>; body: any }> = [];
	const request = async (url: string, init: Record<string, any>) => {
		calls.push({ url, init, body: JSON.parse(String(init.body)) });
		const next = responses.shift() ?? { ok: true, status: 200 };
		if (next instanceof Error) throw next;
		return next;
	};
	return { calls, request };
}

test("export requires both keys and reports nothing when they are absent", () => {
	assert.equal(langfuseConfigFromEnvironment({}), undefined);
	assert.equal(langfuseConfigFromEnvironment({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: " " }), undefined);
	assert.deepEqual(langfuseConfigFromEnvironment({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" }), {
		baseUrl: "https://cloud.langfuse.com", publicKey: "pk", secretKey: "sk",
	});
	assert.equal(langfuseConfigFromEnvironment({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "ftp://bad" })?.baseUrl, "https://cloud.langfuse.com");
	assert.equal(langfuseConfigFromEnvironment({ LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "https://us.cloud.langfuse.com/" })?.baseUrl, "https://us.cloud.langfuse.com");
});

test("an ended span becomes one OTLP span carrying usage details and no local paths", async () => {
	const { calls, request } = stubRequest();
	const exporter = new LangfuseExporterV1(CONFIG, { request });
	exporter.append(start("s".repeat(16), "pi.ai.request", {
		"pi.session.id": "session-1",
		"pi.ai.model": "test-model",
		"pi.usage.input_tokens": 120,
		"pi.usage.output_tokens": 30,
		"pi.usage.cache_read_tokens": 40,
		"pi.usage.reasoning_tokens": 7,
		"rotom.product.root": "/Users/example/private-checkout",
	}, "p".repeat(16)));
	exporter.append(end("s".repeat(16), "pi.ai.request", "ok", { "pi.usage.output_tokens": 30 }));
	await exporter.flush();

	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://langfuse.test/api/public/otel/v1/traces");
	assert.equal(calls[0].init.headers.authorization, "Bearer sk-test");
	assert.equal(calls[0].init.headers["langfuse-project-id"], "pk-test");
	const span = calls[0].body.resourceSpans[0].scopeSpans[0].spans[0];
	assert.equal(span.traceId, "0".repeat(16) + "1".repeat(16));
	assert.equal(span.spanId, "s".repeat(16));
	assert.equal(span.parentSpanId, "p".repeat(16));
	assert.equal(span.status.code, 1);
	assert.equal(Date.parse(START) * 1e6, Number(span.startTimeUnixNano));
	assert.equal(Date.parse(END) * 1e6, Number(span.endTimeUnixNano));
	const attributes = Object.fromEntries(span.attributes.map((entry: any) => [entry.key, entry.value]));
	assert.equal(attributes["langfuse.session.id"].stringValue, "session-1");
	assert.equal(attributes["langfuse.observation.type"].stringValue, "generation");
	assert.equal(attributes["langfuse.observation.model.name"].stringValue, "test-model");
	assert.equal(attributes["gen_ai.usage.input_tokens"].intValue, "120");
	assert.equal(attributes["rotom.product.root"], undefined, "local paths must not leave the machine");
	assert.deepEqual(JSON.parse(attributes["langfuse.observation.usage_details"].stringValue), {
		input: 120, output: 30, cache_read_input_tokens: 40, reasoning: 7,
	});
	for (const key of Object.keys(attributes)) {
		assert.match(key, /^(?:pi\.|langfuse\.|gen_ai\.|rotom\.trace\.)/u, `unexpected exported attribute ${key}`);
	}
	assert.equal(exporter.spansExported, 1);
	assert.equal(exporter.healthy, true);
});

test("tool spans are typed as tools and error status is the only error level", async () => {
	const { calls, request } = stubRequest();
	const exporter = new LangfuseExporterV1(CONFIG, { request });
	exporter.append(start("a".repeat(16), "pi.tool.execute"));
	exporter.append(end("a".repeat(16), "pi.tool.execute", "error"));
	exporter.append(start("b".repeat(16), "pi.agent.turn"));
	exporter.append(end("b".repeat(16), "pi.agent.turn", "aborted"));
	await exporter.flush();
	const spans = calls[0].body.resourceSpans[0].scopeSpans[0].spans;
	const statusOf = (span: any) => span.attributes.find((entry: any) => entry.key === "langfuse.observation.type")?.value.stringValue;
	assert.equal(statusOf(spans[0]), "tool");
	assert.equal(spans[0].status.code, 2);
	assert.equal(statusOf(spans[1]), "agent");
	assert.equal(spans[1].status.code, 0);
	assert.equal(spans[1].attributes.find((entry: any) => entry.key === "rotom.trace.status")?.value.stringValue, "aborted");
});

test("a rejected or unreachable endpoint stays passive and never retries", async () => {
	const rejected = stubRequest([{ ok: false, status: 401 }, { ok: true, status: 200 }]);
	const exporter = new LangfuseExporterV1(CONFIG, { request: rejected.request });
	exporter.append(start("c".repeat(16), "pi.agent.run"));
	exporter.append(end("c".repeat(16), "pi.agent.run"));
	assert.equal(await exporter.flush(), true);
	assert.equal(rejected.calls.length, 1, "a failed batch is dropped, not replayed");
	assert.equal(exporter.spansDropped, 1);
	assert.equal(exporter.requestsFailed, 1);
	assert.equal(exporter.healthy, false);
	assert.equal(exporter.lastStatus, 401);

	const offline = stubRequest([new Error("fetch failed")]);
	const offlineExporter = new LangfuseExporterV1(CONFIG, { request: offline.request });
	offlineExporter.append(start("d".repeat(16), "pi.agent.run"));
	offlineExporter.append(end("d".repeat(16), "pi.agent.run"));
	await offlineExporter.flush();
	assert.equal(offlineExporter.spansDropped, 1);
});

test("unfinished spans and post-close records are dropped instead of exported as complete", async () => {
	const { calls, request } = stubRequest();
	const exporter = new LangfuseExporterV1(CONFIG, { request });
	exporter.append(start("e".repeat(16), "pi.session.runtime"));
	await exporter.close();
	exporter.append(start("f".repeat(16), "pi.agent.run"));
	exporter.append(end("f".repeat(16), "pi.agent.run"));
	assert.equal(exporter.spansDropped, 3);
	assert.equal(calls.length, 0);
});

test("fanout sends every record to every sink and survives a throwing sink", async () => {
	const received: string[] = [];
	const makeSink = (name: string, throws = false): TraceSinkV1 => ({
		append(record) { if (throws) throw new Error("sink failure"); received.push(`${name}:${record.spanId}`); },
		async flush() { return true; },
		async close() { return true; },
		healthy: true,
	});
	const fanout = new TraceFanoutV1([makeSink("broken", true), makeSink("healthy")]);
	fanout.append(start("g".repeat(16), "pi.agent.run"));
	fanout.append(end("g".repeat(16), "pi.agent.run"));
	assert.deepEqual(received, ["healthy:" + "g".repeat(16), "healthy:" + "g".repeat(16)]);
	assert.equal(await fanout.close(), true);
});

test("a session with Langfuse configured writes both the local trace and one remote batch", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-langfuse-wiring-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const sessionDirectory = join(root, "sessions");
	mkdirSync(sessionDirectory, { recursive: true });
	const sessionFile = join(sessionDirectory, "session.jsonl");
	writeFileSync(sessionFile, "{\"type\":\"session\"}\n", { mode: 0o600 });
	const { calls, request } = stubRequest();
	const originalFetch = globalThis.fetch;
	const originalEnvironment = { ...process.env };
	globalThis.fetch = request as unknown as typeof fetch;
	process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
	process.env.LANGFUSE_SECRET_KEY = "sk-test";
	process.env.LANGFUSE_BASE_URL = "https://langfuse.test";
	delete process.env.ROTOM_OBSERVABILITY;
	t.after(() => {
		globalThis.fetch = originalFetch;
		process.env = originalEnvironment;
	});
	const notices: string[] = [];
	const ctx = {
		mode: "print",
		model: { provider: "test-provider", id: "test-model", api: "test-api" },
		thinkingLevel: "off",
		sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "session-lf" },
		ui: { notify(message: string) { notices.push(message); } },
	};
	const harness = extensionHarness();
	await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
	await harness.emit("before_agent_start", { type: "before_agent_start", prompt: "hi", images: [], systemPrompt: "sys", systemPromptOptions: { selectedTools: [] } }, ctx);
	await harness.emit("agent_start", { type: "agent_start" }, ctx);
	await harness.emit("turn_start", { type: "turn_start", turnIndex: 0 }, ctx);
	await harness.emit("before_provider_headers", { type: "before_provider_headers" }, ctx);
	await harness.emit("message_end", { type: "message_end", message: assistantMessage("stop") }, ctx);
	await harness.emit("agent_end", { type: "agent_end", messages: [assistantMessage("stop")] }, ctx);
	await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	await harness.commands.get("trace").handler("", ctx);

	assert.ok(readFileSync(localTracePathForSessionFile(sessionFile), "utf8").includes("pi.session.runtime"), "local trace still written");
	assert.ok(calls.length >= 1, "remote export attempted with configured keys");
	const posted = calls.flatMap((call) => call.body.resourceSpans[0].scopeSpans[0].spans);
	assert.ok(posted.some((span: any) => span.name === "pi.ai.request"));
	assert.ok(posted.some((span: any) => span.name === "pi.session.runtime"));
	assert.match(notices.at(-1) ?? "", /Local metadata trace: [\s\S]*records=\d+/u);
	assert.match(notices.at(-1) ?? "", /Langfuse export https:\/\/langfuse.test: spans=\d+ dropped=0 failed_requests=0 healthy=true/u);
});
