import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { cmReceiptFromUsage, type CmMetrics } from "./cm-metrics.ts";
import type { ProductRuntimeSelection } from "./product-runtime.ts";

/** Selection policy for this synthetic replay only. Production routing and the loop gate are unchanged. */
export const CM_ROUTES = [
	{ provider: "tokenswitch", id: "Deepseek-V4.1-Flash-1214", thinking: "xhigh", api: "openai-completions" },
	{ provider: "qoder", id: "ultimate", thinking: "xhigh", api: "qoder" },
	{ provider: "qoder", id: "dfmodel", thinking: "high", api: "qoder" },
	{ provider: "openai-codex", id: "gpt-6.3-astra", thinking: "xhigh", api: "openai-codex-responses" },
	{ provider: "google-ai-ultra", id: "gemini-4-neon", thinking: "xhigh", api: "google-interactions" },
] as const;
export type CmRoute = typeof CM_ROUTES[number];
type Runtime = Pick<ProductRuntimeSelection["runtime"]["ModelRuntime"]["prototype"], "streamSimple">;
type Options = {
	route: () => { provider: string; id: string; thinking: string };
	isBackground: () => boolean;
	signal: AbortSignal;
	/** Budget and authorization are supplied by the campaign, separately from its measurements. */
	admit?: (window: number) => void;
	record?: (usage: Usage | undefined, complete: boolean, window: number) => void;
};

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Positions in consecutive main payloads. No payloads or digests leave the observer. */
export function trackCmPrefix() {
	const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
	let previous: { header: string; rows: string[] } | undefined;
	return (payload: unknown) => {
		const body = object(payload);
		const messages = body.messages ?? body.input ?? body.contents;
		const prior = previous;
		if (!Array.isArray(messages)) {
			previous = undefined;
			return null;
		}
		const header = digest([body.system, body.instructions, body.tools]);
		const rows = messages.map(digest);
		previous = { header, rows };
		if (!prior) return null;
		const index = prior.rows.findIndex((value, i) => value !== rows[i]);
		return { changed: index < 0 ? null : index, header: prior.header !== header };
	};
}

function matchesModel(model: Model<Api>, selected: CmRoute) {
	return model.provider === selected.provider && model.id === selected.id && model.api === selected.api;
}

function matchesPayload(payload: unknown, route: CmRoute) {
	const body = object(payload);
	if (body.model !== route.id) return false;
	switch (route.api) {
		case "qoder":
			// This hook runs before Qoder serializes the bound effort into its COSY parameters.
			return body.enable_thinking !== false && body.reasoning_effort === route.thinking;
		case "openai-completions":
			return body.reasoning_effort === route.thinking;
		case "google-interactions":
			return object(body.generation_config).thinking_level === route.thinking;
		case "openai-codex-responses": {
			// A replay may pin an older baseline; the last configuration update wins.
			let effort = object(body.reasoning).effort;
			if (Array.isArray(body.input)) {
				for (const item of body.input) {
					const entry = object(item);
					if (entry.type === "configuration_update") effort = object(entry.reasoning).effort;
				}
			}
			return effort === route.thinking;
		}
	}
}

function finalUsage(api: CmRoute["api"], data: unknown) {
	const event = object(data);
	if (api === "google-interactions") {
		if (event.event_type === "interaction.completed") return object(event.interaction).usage;
	} else if (api === "openai-codex-responses") {
		if (event.type === "response.completed" || event.type === "response.done" || event.type === "response.incomplete" || event.type === "response.failed") {
			return object(event.response).usage;
		}
	} else if (api === "openai-completions") {
		return event.usage;
	}
	// Qoder does not expose raw chunks on this hook. Its session-scoped credit collector owns Cr.
}

/**
 * Wrap a fresh product runtime for one replay task. Observe raw usage via the adapter's parsed-event hook
 * rather than consuming the response body twice. Never retain request bodies, headers or raw stream events.
 */
export async function instrumentCmRuntime(
	runtime: Runtime, product: ProductRuntimeSelection, meter: CmMetrics, options: Options,
) {
	const entry = pathToFileURL(resolve(product.verified.packageRoot, "../pi-ai/dist/index.js")).href;
	const { AssistantMessageEventStream: Stream } = await import(entry) as { AssistantMessageEventStream: new () => ReturnType<Runtime["streamSimple"]> };
	const original = runtime.streamSimple.bind(runtime);
	const pending = new Set<Promise<void>>();
	const stop = new AbortController();
	const prefix = trackCmPrefix();
	const stats = {
		attempts: 0, verified: 0, mismatch: false, statuses: [] as number[], window: 0,
		prefixes: [] as ReturnType<typeof prefix>[],
		errors: 0, aborted: 0, accountingFailed: false, main: 0, background: 0, summary: 0, rawReceipts: 0,
	};
	const mismatch = (): never => {
		stats.mismatch = true;
		stop.abort();
		throw new Error("Context replay model or request verification mismatch");
	};
	runtime.streamSimple = (model, context, request = {}) => {
		const expected = options.route();
		const route = CM_ROUTES.find(r => r.provider === expected.provider && r.id === expected.id && r.thinking === expected.thinking);
		const window = model.contextWindow;
		if (!route || !matchesModel(model, route) || request.reasoning !== route.thinking ||
			!Number.isSafeInteger(window) || window <= 0 || stats.mismatch) return mismatch();
		const signal = AbortSignal.any(request.signal
			? [options.signal, request.signal, stop.signal] : [options.signal, stop.signal]);
		signal.throwIfAborted();
		const kind = options.isBackground() ? "background" : request.cacheRetention === "none" ? "summary" : "main";
		options.admit?.(window);
		stats.attempts++;
		stats[kind]++;
		stats.window = window;
		const attempt = meter.start(kind);
		const forwarded = new Stream();
		let verified = false, responseSeen = false, recorded = false;
		const record = (usage?: Usage, complete = false) => {
			if (recorded) return;
			recorded = true;
			try {
				options.record?.(usage, complete, window);
			} catch {
				stats.accountingFailed = true;
				stop.abort();
			}
		};
		const send = async () => {
			let receipt: ReturnType<typeof cmReceiptFromUsage> | undefined;
			try {
				const source = original(model, context, {
					...request, signal, transport: "sse", maxRetries: 0,
					async onPayload(payload, actual) {
						if (verified || !matchesModel(actual, route)) return mismatch();
						const replacement = await request.onPayload?.(payload, actual);
						signal.throwIfAborted();
						const final = replacement === undefined ? payload : replacement;
						if (!matchesPayload(final, route)) return mismatch();
						if (kind === "main") stats.prefixes.push(prefix(final));
						verified = true;
						stats.verified++;
						return replacement;
					},
					async onResponse(response, actual) {
						if (!verified || responseSeen || !matchesModel(actual, route) ||
							!Number.isInteger(response.status) || response.status < 100 || response.status > 599) return mismatch();
						responseSeen = true;
						stats.statuses.push(response.status);
						await request.onResponse?.(response, actual);
					},
					async onProviderStreamEvent(data, actual) {
						if (!verified || !matchesModel(actual, route)) return mismatch();
						const usage = finalUsage(route.api, data);
						if (usage) receipt = cmReceiptFromUsage(route.api, usage);
						await request.onProviderStreamEvent?.(data, actual);
					},
				});
				for await (const event of source) {
					// Setup errors before dispatch can legitimately lack any request hook.
					if (event.type !== "error" && !verified) mismatch();
					if (event.type === "done" || event.type === "error") {
						const m = event.type === "done" ? event.message : event.error;
						if (m.provider !== route.provider || m.model !== route.id || m.api !== route.api) mismatch();
						if (receipt) { attempt.receipt(receipt); stats.rawReceipts++; receipt = undefined; }
						if (event.type === "error") {
							if (event.reason === "aborted") stats.aborted++; else stats.errors++;
						}
						record(m.usage, event.type === "done");
						attempt.event(event);
						if (stats.accountingFailed) throw new Error("Replay accounting failed");
						forwarded.push(event);
						return;
					}
					attempt.event(event);
					forwarded.push(event);
				}
				throw new Error("Transport ended without a terminal event");
			} catch {
				// Do not leak a thrown response or an extension error in a synthetic terminal.
				const reason = signal.aborted ? "aborted" : "error";
				if (reason === "aborted") stats.aborted++; else stats.errors++;
				record();
				if (receipt) { attempt.receipt(receipt); stats.rawReceipts++; }
				attempt.event({ type: "error", reason });
				forwarded.push({ type: "error", reason, error: {
					role: "assistant", provider: route.provider, model: route.id, api: route.api, content: [],
					timestamp: Date.now(), stopReason: reason, errorMessage: "Context replay stream interrupted",
					usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0,
						cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 } },
				} });
			}
		};
		const completion = send();
		pending.add(completion);
		void completion.then(() => pending.delete(completion));
		return forwarded;
	};
	return { stats, async settle() { while (pending.size) await Promise.all(pending); } };
}
