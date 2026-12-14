import type { TraceAttributes, TraceRecord, TraceStatus } from "./trace-schema.ts";
import type { TraceSinkV1 } from "./trace-writer.ts";

const DEFAULT_BASE_URL = "https://cloud.langfuse.com";
const INGESTION_PATH = "/api/public/otel/v1/traces";
const REQUEST_TIMEOUT_MS = 10_000;
const FLUSH_INTERVAL_MS = 5_000;
const CLOSE_TIMEOUT_MS = 3_000;
const MAX_BATCH_SPANS = 256;
const MAX_OPEN_SPANS = 2_048;
const MAX_QUEUED_BATCHES = 4;
const MAX_ATTRIBUTE_VALUE = 256;

/** Removed before egress: local absolute paths would name this machine's user and checkouts. */
const REMOTE_EXCLUDED_ATTRIBUTE = /\.(?:path|root)$/u;
/** Rejected by Langfuse ingestion; never send keys it would silently drop. */
const RESERVED_ATTRIBUTE_SEGMENT = /(?:^|\.)(?:__proto__|constructor|prototype)(?:\.|$)/u;

const OBSERVATION_TYPE_BY_SPAN: Readonly<Record<string, string>> = {
	"pi.agent.operation": "agent",
	"pi.agent.run": "agent",
	"pi.agent.turn": "agent",
	"pi.ai.request": "generation",
	"pi.tool.execute": "tool",
};

const USAGE_DETAIL_KEYS: ReadonlyArray<readonly [attribute: string, detail: string]> = [
	["pi.usage.input_tokens", "input"],
	["pi.usage.output_tokens", "output"],
	["pi.usage.cache_read_tokens", "cache_read_input_tokens"],
	["pi.usage.cache_write_tokens", "cache_creation_input_tokens"],
	["pi.usage.reasoning_tokens", "reasoning"],
];

export type LangfuseConfigV1 = { baseUrl: string; publicKey: string; secretKey: string };

type RemoteSpan = {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	startedAt: string;
	attributes: TraceAttributes;
};

type OpenSpan = RemoteSpan;

type FetchV1 = (input: string, init: Record<string, unknown>) => Promise<{ ok: boolean; status: number }>;

export function langfuseConfigFromEnvironment(env: NodeJS.ProcessEnv = process.env): LangfuseConfigV1 | undefined {
	const publicKey = nonEmpty(env.LANGFUSE_PUBLIC_KEY);
	const secretKey = nonEmpty(env.LANGFUSE_SECRET_KEY);
	if (!publicKey || !secretKey) return undefined;
	return { baseUrl: baseUrlFromEnvironment(env.LANGFUSE_BASE_URL) ?? DEFAULT_BASE_URL, publicKey, secretKey };
}

function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function baseUrlFromEnvironment(value: string | undefined): string | undefined {
	const trimmed = nonEmpty(value)?.replace(/\/+$/u, "");
	if (!trimmed || !/^https?:\/\//u.test(trimmed) || /\s/u.test(trimmed) || trimmed.includes("@")) return undefined;
	return trimmed;
}

function unixNanos(timestamp: string): number {
	const milliseconds = Date.parse(timestamp);
	const safe = Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : Date.now();
	return safe * 1_000_000;
}

function anyValue(value: string | number | boolean): Record<string, unknown> {
	if (typeof value === "string") return { stringValue: value.slice(0, MAX_ATTRIBUTE_VALUE) };
	if (typeof value === "boolean") return { boolValue: value };
	return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

function remoteAttributes(attributes: TraceAttributes): Array<{ key: string; value: Record<string, unknown> }> {
	const entries: Array<{ key: string; value: Record<string, unknown> }> = [];
	for (const [key, value] of Object.entries(attributes)) {
		if (!key || key.length > 128 || REMOTE_EXCLUDED_ATTRIBUTE.test(key) || RESERVED_ATTRIBUTE_SEGMENT.test(key)) continue;
		if (Array.isArray(value)) {
			if (!value.length || value.length > 16) continue;
			entries.push({ key, value: { arrayValue: { values: value.map((item) => anyValue(item)) } } });
			continue;
		}
		entries.push({ key, value: anyValue(value) });
	}
	return entries;
}

/**
 * Langfuse derives usage, model and observation type from its own attribute
 * conventions, so the pi.* metadata must be translated instead of forwarded raw.
 */
function langfuseAttributes(span: RemoteSpan, attributes: TraceAttributes): TraceAttributes {
	const derived: TraceAttributes = {};
	const sessionId = attributes["pi.session.id"];
	if (typeof sessionId === "string") derived["langfuse.session.id"] = sessionId;
	const observationType = OBSERVATION_TYPE_BY_SPAN[span.name];
	if (observationType) derived["langfuse.observation.type"] = observationType;
	if (!span.parentSpanId) derived["langfuse.trace.name"] = "rotom session";
	const model = attributes["pi.ai.model"];
	if (typeof model === "string" && observationType === "generation") derived["langfuse.observation.model.name"] = model;
	const details = Object.fromEntries(USAGE_DETAIL_KEYS
		.map(([attribute, detail]) => [detail, attributes[attribute]] as const)
		.filter((entry): entry is readonly [string, number] => typeof entry[1] === "number"));
	if (Object.keys(details).length) derived["langfuse.observation.usage_details"] = JSON.stringify(details);
	const input = attributes["pi.usage.input_tokens"];
	const output = attributes["pi.usage.output_tokens"];
	if (typeof input === "number") derived["gen_ai.usage.input_tokens"] = input;
	if (typeof output === "number") derived["gen_ai.usage.output_tokens"] = output;
	return derived;
}

function otlpStatus(status: TraceStatus | undefined): { code: number } {
	// Aborted and unknown are not failures of the operation; keep them out of ERROR
	// so the Langfuse error rate stays a real error rate.
	return { code: status === "error" ? 2 : status === "ok" ? 1 : 0 };
}

function otlpSpan(span: RemoteSpan, end: TraceRecord): Record<string, unknown> {
	const attributes = { ...span.attributes, ...(end.attributes ?? {}) };
	const startedAtNanos = unixNanos(span.startedAt);
	const endedAtNanos = Math.max(startedAtNanos, unixNanos(end.timestamp));
	return {
		traceId: span.traceId,
		spanId: span.spanId,
		...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
		name: span.name,
		kind: 1,
		startTimeUnixNano: String(startedAtNanos),
		endTimeUnixNano: String(endedAtNanos),
		attributes: remoteAttributes({
			...attributes,
			...(end.status && end.status !== "ok" ? { "rotom.trace.status": end.status } : {}),
			...langfuseAttributes(span, attributes),
		}),
		status: otlpStatus(end.status),
	};
}

function otlpPayload(spans: Array<Record<string, unknown>>): string {
	return JSON.stringify({
		resourceSpans: [{
			resource: { attributes: [{ key: "service.name", value: { stringValue: "rotom" } }] },
			scopeSpans: [{ scope: { name: "rotom.observability", version: "1" }, spans }],
		}],
	});
}

/**
 * Opt-in Langfuse export: only created when both LANGFUSE_PUBLIC_KEY and
 * LANGFUSE_SECRET_KEY are set, and it reuses the sanitized local metadata
 * attributes. No prompts, tool arguments, results or error texts exist here.
 */
export class LangfuseExporterV1 implements TraceSinkV1 {
	readonly config: LangfuseConfigV1;
	private readonly request: FetchV1;
	private readonly openSpans = new Map<string, OpenSpan>();
	private batch: Array<Record<string, unknown>> = [];
	private chain: Promise<void> = Promise.resolve();
	private queuedBatches = 0;
	private timer?: NodeJS.Timeout;
	private closed = false;
	spansExported = 0;
	spansDropped = 0;
	requestsFailed = 0;
	lastStatus?: number;

	constructor(config: LangfuseConfigV1, options: { request?: FetchV1 } = {}) {
		this.config = config;
		this.request = options.request ?? ((input, init) => fetch(input, init) as unknown as Promise<{ ok: boolean; status: number }>);
	}

	append(record: TraceRecord): void {
		if (this.closed) { this.spansDropped += 1; return; }
		if (record.kind === "span_start") {
			if (this.openSpans.size >= MAX_OPEN_SPANS) { this.spansDropped += 1; return; }
			this.openSpans.set(record.spanId, {
				traceId: record.traceId,
				spanId: record.spanId,
				...(record.parentSpanId ? { parentSpanId: record.parentSpanId } : {}),
				name: record.name,
				startedAt: record.timestamp,
				attributes: record.attributes ?? {},
			});
			return;
		}
		const open = this.openSpans.get(record.spanId);
		this.openSpans.delete(record.spanId);
		if (!open) { this.spansDropped += 1; return; }
		this.batch.push(otlpSpan(open, record));
		if (this.batch.length >= MAX_BATCH_SPANS) this.enqueueBatch();
		else this.scheduleFlush();
	}

	async flush(timeoutMs = CLOSE_TIMEOUT_MS): Promise<boolean> {
		this.enqueueBatch();
		return this.awaitChain(timeoutMs);
	}

	async close(timeoutMs = CLOSE_TIMEOUT_MS): Promise<boolean> {
		if (!this.closed) {
			this.closed = true;
			if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
			// The recorder ends every span before closing; anything still open here
			// lost its end event and must not be reported as a complete span.
			this.spansDropped += this.openSpans.size;
			this.openSpans.clear();
		}
		this.enqueueBatch();
		return this.awaitChain(timeoutMs);
	}

	get healthy(): boolean { return this.requestsFailed === 0; }

	private scheduleFlush(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => { this.timer = undefined; this.enqueueBatch(); }, FLUSH_INTERVAL_MS);
		this.timer.unref?.();
	}

	private enqueueBatch(): void {
		if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
		if (!this.batch.length) return;
		const spans = this.batch;
		this.batch = [];
		if (this.queuedBatches >= MAX_QUEUED_BATCHES) { this.spansDropped += spans.length; return; }
		this.queuedBatches += 1;
		const body = otlpPayload(spans);
		this.chain = this.chain
			.then(() => this.send(body, spans.length))
			.then(() => { this.queuedBatches -= 1; });
	}

	private async send(body: string, spanCount: number): Promise<void> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		timer.unref?.();
		try {
			const response = await this.request(`${this.config.baseUrl}${INGESTION_PATH}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${this.config.secretKey}`,
					"langfuse-project-id": this.config.publicKey,
					"x-langfuse-ingestion-version": "4",
				},
				body,
				signal: controller.signal,
			});
			this.lastStatus = response.status;
			if (response.ok) { this.spansExported += spanCount; return; }
		} catch {
			// Network failure and deadline are one passive drop: tracing never throws
			// into the session and never retries a possibly accepted batch.
		} finally {
			clearTimeout(timer);
		}
		this.requestsFailed += 1;
		this.spansDropped += spanCount;
	}

	private async awaitChain(timeoutMs: number): Promise<boolean> {
		let timer: NodeJS.Timeout | undefined;
		const completed = await Promise.race([
			this.chain.then(() => true),
			new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); timer.unref?.(); }),
		]);
		if (timer) clearTimeout(timer);
		return completed;
	}
}
