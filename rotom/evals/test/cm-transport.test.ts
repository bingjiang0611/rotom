import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { CmMetrics, summarizeCmMetrics } from "../src/cm-metrics.ts";
import { CM_ROUTES, instrumentCmRuntime } from "../src/cm-transport.ts";
import { loadProductRuntime } from "../src/product-runtime.ts";

const product = await loadProductRuntime();
const api = pathToFileURL(resolve(product.verified.packageRoot, "../pi-ai/dist/index.js")).href;
const { AssistantMessageEventStream: Stream } = await import(api) as { AssistantMessageEventStream: new () => ReturnType<typeof product.runtime.ModelRuntime.prototype.streamSimple> };
type Route = typeof CM_ROUTES[number];
const route = (id: string) => CM_ROUTES.find(r => r.id === id)!;
const context = { messages: [] };

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(() => { throw new Error("offline fixture"); })); });
afterEach(() => { expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

function model(r: Route) {
	return { provider: r.provider, id: r.id, api: r.api, contextWindow: 272000 } as Model<Api>;
}
function frame(r: Route) {
	const shared = { model: r.id, stream: true, hidden: "PRIVATE_PAYLOAD" };
	if (r.api === "google-interactions") return { ...shared, generation_config: { thinking_level: r.thinking } };
	if (r.api === "openai-codex-responses") return {
		...shared, reasoning: { effort: "low" },
		input: [{ type: "configuration_update", reasoning: { effort: "high" } },
			{ type: "configuration_update", reasoning: { effort: r.thinking } }],
	};
	return { ...shared, reasoning_effort: r.thinking };
}
function response(m: Model<Api>): AssistantMessage {
	return { role: "assistant", provider: m.provider, model: m.id, api: m.api, timestamp: 7, stopReason: "stop",
		content: [{ type: "text", text: "PRIVATE_SUCCESS" }], usage: { input: 2000, output: 12, cacheRead: 0, cacheWrite: 0,
			totalTokens: 2012, cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } } };
}
function fixture(work: (m: Model<Api>, options: SimpleStreamOptions) => Promise<void>) {
	const original = vi.fn((m: Model<Api>, _context: unknown, opts: SimpleStreamOptions = {}) => {
		const stream = new Stream();
		void work(m, opts).then(() => {
			const message = response(m);
			stream.push({ type: "text_delta", delta: "PRIVATE_SUCCESS", contentIndex: 0, partial: message });
			stream.push({ type: "done", reason: "stop", message });
		}, () => stream.push({ type: "error", reason: "error",
			error: { ...response(m), stopReason: "error", errorMessage: "PRIVATE_ERROR" } }));
		return stream;
	});
	return { streamSimple: original as typeof product.runtime.ModelRuntime.prototype.streamSimple, original };
}

it.each(CM_ROUTES)("verifies and forwards $provider/$id, including an explicit zero cache receipt", async r => {
	const m = model(r);
	const opts = { route: () => r, isBackground: () => false, signal: new AbortController().signal, admit: vi.fn(), record: vi.fn() };
	const originalPayload = vi.fn(() => frame(r));
	const originalResponse = vi.fn();
	const originalEvent = vi.fn();
	const runtime = fixture(async (wireModel, parameters) => {
		expect(parameters).toMatchObject({ transport: "sse", maxRetries: 0 });
		expect(await parameters.onPayload?.({}, wireModel)).toEqual(frame(r));
		await parameters.onResponse?.({ status: 200, headers: { private: "PRIVATE_HEADERS" } }, wireModel);
		const event = r.api === "google-interactions"
			? { event_type: "interaction.completed", interaction: { usage: { total_input_tokens: 2000, total_cached_tokens: 0, total_output_tokens: 12 } } }
			: r.api === "openai-codex-responses"
				? { type: "response.completed", response: { usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 12 } } }
				: { usage: { prompt_tokens: 2000, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens: 12 } };
		if (r.api !== "qoder") await parameters.onProviderStreamEvent?.(event, wireModel);
	});
	const meter = new CmMetrics();
	const check = await instrumentCmRuntime(runtime, product, meter, opts);
	const result = await runtime.streamSimple(m, context, {
		reasoning: r.thinking, transport: "websocket", maxRetries: 9,
		onPayload: originalPayload, onResponse: originalResponse, onProviderStreamEvent: originalEvent,
	}).result();
	await check.settle();
	expect(result.content).toEqual(response(m).content);
	expect(runtime.original).toHaveBeenCalledTimes(1);
	expect(originalPayload).toHaveBeenCalledTimes(1);
	expect(originalResponse).toHaveBeenCalledTimes(1);
	expect(originalEvent).toHaveBeenCalledTimes(r.api === "qoder" ? 0 : 1);
	expect(check.stats).toMatchObject({ attempts: 1, verified: 1, mismatch: false, statuses: [200], window: m.contextWindow });
	expect(opts.admit).toHaveBeenCalledExactlyOnceWith(m.contextWindow);
	expect(opts.record).toHaveBeenCalledExactlyOnceWith(response(m).usage, true, m.contextWindow);
	meter.finish("pass");
	const run = meter.snapshot();
	expect(summarizeCmMetrics([run]).main).toMatchObject({ attempts: 1, totalInput: 2000, cacheRead: r.api === "qoder" ? null : 0 });
	expect(JSON.stringify([check.stats, run])).not.toContain("PRIVATE");
});

it("rejects unlisted routes, model or thinking mismatch before invoking the provider", async () => {
	const r = route("ultimate");
	for (const options of [
		{ selected: r, m: { ...model(r), provider: "other" }, effort: r.thinking },
		{ selected: r, m: model(r), effort: "low" as const },
		{ selected: r, m: { ...model(r), contextWindow: 0 }, effort: r.thinking },
		{ selected: { ...r, id: "unreviewed" }, m: { ...model(r), id: "unreviewed" }, effort: r.thinking },
	]) {
		const runtime = fixture(async () => {});
		const check = await instrumentCmRuntime(runtime, product, new CmMetrics(), {
			route: () => options.selected, isBackground: () => false, signal: new AbortController().signal,
		});
		expect(() => runtime.streamSimple(options.m, context, { reasoning: options.effort })).toThrow();
		expect(runtime.original).not.toHaveBeenCalled();
		expect(check.stats).toMatchObject({ mismatch: true, verified: 0 });
	}
});

it("rejects a post-hook downgrade, missing payload and repeated dispatch attempts", async () => {
	const r = route("gpt-6.3-astra");
	for (const fault of ["downgrade", "missing", "repeat", "unexpected model"]) {
		let dispatches = 0;
		const runtime = fixture(async (m, params) => {
			if (fault === "missing") return;
			await params.onPayload?.(frame(r), m);
			dispatches++;
			if (fault === "repeat") await params.onPayload?.(frame(r), m);
		});
		const meter = new CmMetrics();
		const check = await instrumentCmRuntime(runtime, product, meter, {
			route: () => r, isBackground: () => false, signal: new AbortController().signal,
		});
		const stream = runtime.streamSimple(model(r), context, {
			reasoning: r.thinking,
			onPayload(body) {
				if (fault === "unexpected model") return { ...frame(r), model: "wrong" };
				if (fault === "downgrade") return { ...frame(r), input: [], reasoning: { effort: "medium" } };
				return body;
			},
		});
		expect((await stream.result()).stopReason).toMatch(/error|aborted/);
		await check.settle();
		expect(dispatches).toBe(fault === "repeat" ? 1 : 0);
		expect(check.stats.mismatch).toBe(true);
		expect(() => runtime.streamSimple(model(r), context, { reasoning: r.thinking })).toThrow();
	}
});

it("tracks two simultaneous summaries and preserves both abort signals", async () => {
	const r = route("dfmodel");
	const local = new AbortController(), global = new AbortController();
	const started = Promise.withResolvers<void>();
	let background = true;
	let calls = 0;
	const runtime = fixture(async (m, opts) => {
		await opts.onPayload?.(frame(r), m);
		if (++calls === 2) started.resolve();
		await new Promise((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("fixture"))));
	});
	const meter = new CmMetrics();
	const check = await instrumentCmRuntime(runtime, product, meter, {
		route: () => r, isBackground: () => background, signal: global.signal,
	});
	const first = runtime.streamSimple(model(r), context, { reasoning: r.thinking, signal: local.signal, cacheRetention: "none" });
	background = false;
	const second = runtime.streamSimple(model(r), context, { reasoning: r.thinking, cacheRetention: "none" });
	await started.promise;
	local.abort();
	expect((await first.result()).stopReason).toBe("error");
	global.abort();
	await check.settle();
	expect((await second.result()).stopReason).toBe("error");
	expect(() => runtime.streamSimple(model(r), context, { reasoning: r.thinking })).toThrow();
	meter.finish("provider-error");
	expect(meter.snapshot().attempts.map(a => a.kind)).toEqual(["background", "summary"]);
	expect(check.stats).toMatchObject({ attempts: 2, verified: 2, mismatch: false });
});

it("denies calls over budget even with a background call in flight", async () => {
	const r = route("ultimate");
	const allow = vi.fn<() => void>(() => { throw new Error("budget exhausted"); }).mockImplementationOnce(() => {});
	const runtime = fixture(async (m, req) => { await req.onPayload?.(frame(r), m); });
	const check = await instrumentCmRuntime(runtime, product, new CmMetrics(), {
		route: () => r, signal: new AbortController().signal, isBackground: () => true, admit: allow,
	});
	const request = () => runtime.streamSimple(model(r), context, { reasoning: r.thinking });
	const first = request();
	expect(request).toThrow("budget exhausted");
	await check.settle();
	expect((await first.result()).stopReason).toBe("stop");
	expect(check.stats).toMatchObject({ attempts: 1, verified: 1, background: 1 });
	expect(runtime.original).toHaveBeenCalledTimes(1);
});

it("leaves no dangling stream when setup throws or a source closes prematurely", async () => {
	for (const fault of ["throw", "premature end"]) {
		const r = route("ultimate");
		const runtime = { streamSimple: () => {
			if (fault === "throw") throw new Error("PRIVATE_ERROR_DETAIL");
			const stream = new Stream();
			stream.end();
			return stream;
		} } as Pick<typeof product.runtime.ModelRuntime.prototype, "streamSimple">;
		const meter = new CmMetrics();
		const record = vi.fn();
		const check = await instrumentCmRuntime(runtime, product, meter, {
			route: () => r, signal: new AbortController().signal, isBackground: () => false, record,
		});
		const output = await runtime.streamSimple(model(r), context, { reasoning: r.thinking }).result();
		await check.settle();
		expect(record).toHaveBeenCalledExactlyOnceWith(undefined, false, 272000);
		expect(output.stopReason).toBe("error");
		expect(output.errorMessage).not.toContain("PRIVATE");
		expect(check.stats).toMatchObject({ attempts: 1, verified: 0, errors: 1, mismatch: false });
		meter.finish("provider-error");
		expect(meter.snapshot().attempts[0]).toMatchObject({ totalInput: null, cost: null, ttftMs: null });
	}
});

function frames(r: Route): string {
	const usage = { input_tokens: 80, output_tokens: 10, total_tokens: 90, input_tokens_details: { cached_tokens: 0 } };
	const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };
	const events = r.api === "google-interactions" ? [
		{ event_type: "step.start", index: 0, step: { type: "model_output" } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: "PRIVATE_SUCCESS" } },
		{ event_type: "step.stop", index: 0 },
		{ event_type: "interaction.completed", interaction: { status: "completed", usage: {
			total_tokens: 90, total_input_tokens: 80, total_cached_tokens: 0, total_output_tokens: 7, total_thought_tokens: 3,
		} } },
	] : r.api === "openai-codex-responses" ? [
		{ type: "response.output_item.added", item },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "PRIVATE_SUCCESS" },
		{ type: "response.output_item.done", item: { ...item, status: "completed", content: [{ type: "output_text", text: "PRIVATE_SUCCESS" }] } },
		{ type: "response.completed", response: { status: "completed", usage } },
	] : [
		{ choices: [{ index: 0, delta: { content: "PRIVATE_SUCCESS" }, finish_reason: "stop" }] },
		{ choices: [], usage: { prompt_tokens: 80, prompt_cache_hit_tokens: 0, completion_tokens: 10, total_tokens: 90 } },
	];
	return events.map(e => `${"event_type" in e ? "event: " + e.event_type + "\n" : ""}data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
}

it.each(CM_ROUTES.filter(r => r.api !== "qoder"))("observes the installed $api adapter's actual SSE lifecycle against a fixture", async r => {
	const dist = resolve(product.verified.packageRoot, "../pi-ai/dist");
	const { streamSimple } = await import(pathToFileURL(resolve(dist, "api", r.api + ".js")).href);
	const { normalizeContext } = await import(pathToFileURL(resolve(dist, "utils/transcript.js")).href);
	const runtime = { streamSimple } as Pick<typeof product.runtime.ModelRuntime.prototype, "streamSimple">;
	const m: Model<Api> = { ...model(r), name: r.id, reasoning: true, input: ["text"], maxTokens: 8192, baseUrl: "https://example.invalid",
		thinkingLevelMap: { xhigh: "xhigh" }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const upstream = vi.fn(async () => new Response(frames(r), { headers: { "content-type": "text/event-stream" } }));
	const meter = new CmMetrics();
	const check = await instrumentCmRuntime(runtime, product, meter, {
		route: () => r, isBackground: () => false, signal: new AbortController().signal,
	});
	const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64");
	const transcript = normalizeContext({ messages: [{ role: "user", content: "fixture", timestamp: 1 }] });
	const result = await runtime.streamSimple(m, transcript, {
		fetch: upstream, apiKey: "aaa." + payload + ".bbb", headers: { Authorization: "Bearer fixture" }, reasoning: r.thinking,
	}).result();
	await check.settle();
	meter.finish("pass");
	expect(upstream).toHaveBeenCalledTimes(1);
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(check.stats).toMatchObject({ attempts: 1, verified: 1, rawReceipts: 1, statuses: [200], mismatch: false });
	expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({ totalInput: 80, output: 10, cacheRead: 0, covered: 1, ttftMs: { count: 1 } });
});

it("stops the campaign when an accounting sink fails, before another dispatch", async () => {
	const r = route("ultimate");
	const runtime = fixture(async (m, req) => { await req.onPayload?.(frame(r), m); });
	const record = vi.fn(() => { throw new Error("PRIVATE_RECEIPT_FAILURE"); });
	const meter = new CmMetrics();
	const check = await instrumentCmRuntime(runtime, product, meter, {
		route: () => r, signal: new AbortController().signal, isBackground: () => false, record,
	});
	const request = () => runtime.streamSimple(model(r), context, { reasoning: r.thinking });
	const result = await request().result();
	await check.settle();
	expect(result.stopReason).toMatch(/error|aborted/);
	expect(check.stats).toMatchObject({ accountingFailed: true });
	expect(request).toThrow();
	expect(record).toHaveBeenCalledTimes(1);
	meter.finish("invalid");
	expect(meter.snapshot().attempts[0].totalInput).toBe(2000);
});

it("retains raw usage sent before an interrupted stream even without normalized usage", async () => {
	const r = route("gpt-6.3-astra");
	const runtime = fixture(async (m, opts) => {
		await opts.onPayload?.(frame(r), m);
		await opts.onProviderStreamEvent?.({
			type: "response.failed", response: {
				usage: { input_tokens: 2000, output_tokens: 12, input_tokens_details: { cached_tokens: 0 } },
			},
		}, m);
		throw new Error("fixture");
	});
	const meter = new CmMetrics();
	const check = await instrumentCmRuntime(runtime, product, meter, {
		route: () => r, signal: new AbortController().signal, isBackground: () => false,
	});
	await runtime.streamSimple(model(r), context, { reasoning: r.thinking }).result();
	await check.settle();
	meter.finish("provider-error");
	expect(check.stats).toMatchObject({ rawReceipts: 1, errors: 1, attempts: 1 });
	expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({ cacheRead: 0, output: 12 });
});

it.each(CM_ROUTES.filter(r => r.api === "qoder"))("checks both Qoder hook and COSY parameters for $id", async r => {
	const load = (path: string) => import(pathToFileURL(resolve(product.agentDir, path)).href);
	const { createQoderProvider } = await load("extensions/qoder/provider.mjs");
	const { CATALOG_URL } = await load("extensions/qoder/catalog-auth.mjs");
	const { LEGACY_URL } = await load("extensions/qoder/legacy.mjs");
	const { decodeProbeBody } = await load("../experiments/qoder-provider/probe-wire.mjs");
	const requests: string[] = [];
	const provider = await createQoderProvider({
		piAI: await import(api), authMode: "qodercli",
		getCredential: async () => ({ accessToken: "fixture", uid: "fixture", org: "", machineId: "fixture-machine", fingerprint: "a".repeat(64) }),
		fetchImpl: async (url: string, init: RequestInit) => {
			if (url === CATALOG_URL) return Response.json({ assistant: [{
				key: r.id, display_name: "Fixture", source: "system", enable: true, format: "openai", max_input_tokens: 272000,
				is_reasoning: true, thinking_config: { enabled: { efforts: { high: { is_default: true }, xhigh: {} } } },
			}] });
			expect(url).toBe(LEGACY_URL);
			const wire = decodeProbeBody(init.body);
			expect(wire.parameters.enable_thinking).toBe(true);
			requests.push(wire.parameters.reasoning_effort);
			const data = [
				{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
				{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				{ choices: [], usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40, prompt_tokens_details: { cached_tokens: 12 } } },
			];
			const body = data.map(v => `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify(v) })}\n\n`).join("");
			return new Response(body + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
		},
	});
	const { signal } = new AbortController();
	await provider.refreshModels({ signal, allowNetwork: true, force: true, publish: async (p: { update(): void }) => { p.update(); return true; } });
	const selected = provider.getModels().find((m: Model<Api>) => m.id === r.id);
	const runtime = { streamSimple: provider.streamSimple.bind(provider) };
	const meter = new CmMetrics();
	const check = await instrumentCmRuntime(runtime, product, meter, { route: () => r, isBackground: () => false, signal });
	const result = await runtime.streamSimple(selected, { messages: [{ role: "user", content: "fixture", timestamp: 1 }] }, { reasoning: r.thinking }).result();
	await check.settle();
	meter.finish("pass");
	expect(result.stopReason).toBe("stop");
	expect(requests).toEqual([r.thinking]);
	expect(check.stats).toMatchObject({ attempts: 1, verified: 1, statuses: [200], rawReceipts: 0 });
	expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({ cacheRead: 12, totalInput: 30 });
});
