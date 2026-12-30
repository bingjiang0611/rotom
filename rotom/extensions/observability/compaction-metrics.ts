import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LOCAL_TRACE_SCHEMA_V1, boundedTag, finiteNumber, record, type TraceAttributes, type TraceRecord } from "./trace-schema.ts";
import type { LocalTraceWriterV1 } from "./trace-writer.ts";
import { opaqueDigest } from "./tool-metadata.ts";

export type CompactionOutcome = "deferred" | "compacted" | "cancelled" | "failed";

type Candidate = {
	span: TraceRecord;
	startedAt: number;
	requests: number;
	reports: number;
	tokens: number;
	readyAt?: number;
	takeAt?: number;
	selected?: boolean;
};

const discardReasons = new Set(["error", "timeout", "oversized", "stale", "model", "thinking", "branch", "overflow",
	"extension", "cancelled", "disabled", "reload", "manual", "abort", "offload"]);

// Old Pi reports an offload as cancellation. Limit the fallback to that runtime.
function legacyOffload(ctx: ExtensionContext, anchor: string) {
	const manager = ctx.sessionManager;
	let entry = manager.getLeafEntry?.();
	let offload: Record<string, unknown> | undefined;
	for (let depth = 0; entry && entry.id !== anchor && depth < 64; depth++) {
		if (entry.type === "custom" && entry.customType === "sol-pi-compaction-offload") offload = record(entry.data);
		if (entry.parentId === anchor) return offload?.version === 1 ? offload : undefined;
		if (!entry.parentId) break;
		entry = manager.getEntry(entry.parentId);
	}
	return undefined;
}

export class CompactionMetrics {
	private candidate?: Candidate;
	private anchor?: string;
	sequence = 0;
	private metrics?: TraceAttributes;
	private readonly writer: LocalTraceWriterV1;
	private readonly session: { traceId: string; spanId: string; sessionId: string };

	constructor(writer: LocalTraceWriterV1, session: { traceId: string; spanId: string; sessionId: string }) {
		this.writer = writer;
		this.session = session;
	}

	start(anchor?: string): void {
		this.sequence++;
		this.anchor = anchor;
		this.metrics = {};
	}

	// One observer per admitted candidate. A late response must never update a successor.
	observer() {
		let candidate: Candidate | undefined;
		return (update: unknown) => {
			const event = record(update);
			if (!event) return;
			if (event.phase === "start") {
				const model = boundedTag(event.model);
				const provider = boundedTag(event.provider, 128);
				const before = finiteNumber(event.tokensBefore);
				const span: TraceRecord = {
					schema: LOCAL_TRACE_SCHEMA_V1, kind: "span_start", name: "pi.session.compaction.precompute",
					traceId: this.session.traceId, parentSpanId: this.session.spanId, spanId: randomBytes(8).toString("hex"),
					timestamp: new Date().toISOString(),
					attributes: {
						"pi.session.id": this.session.sessionId,
						...(model ? { "pi.ai.model": model } : {}),
						...(provider ? { "pi.ai.provider": provider } : {}),
						...(before !== undefined ? { "pi.compaction.tokens_before": before } : {}),
					},
				};
				candidate = { span, startedAt: performance.now(), requests: 0, reports: 0, tokens: 0 };
				this.candidate = candidate;
				return;
			}
			if (!candidate || this.candidate !== candidate) return;
			switch (event.phase) {
				case "request": candidate.requests++; break;
				case "usage": {
					const tokens = finiteNumber(event.totalTokens);
					// Pi also emits an all-zero usage object for failures with no provider receipt.
					if (tokens !== undefined && tokens > 0) {
						candidate.reports++;
						candidate.tokens += tokens;
					}
					break;
				}
				case "ready": candidate.readyAt = performance.now(); break;
				case "take": candidate.takeAt = performance.now(); break;
				case "end": {
					// Selection precedes the final staleness check and the actual checkpoint write.
					if (event.reason === "selected" && this.metrics) candidate.selected = true;
					else this.finishCandidate(typeof event.reason === "string" && discardReasons.has(event.reason) ? event.reason : "unknown");
				}
			}
		};
	}

	private finishCandidate(outcome: string): void {
		const candidate = this.candidate;
		if (!candidate) return;
		this.candidate = undefined;
		const { span, startedAt, requests, reports, tokens, readyAt, takeAt } = candidate;
		// Emit a completed lifecycle together: a cached result is not a stalled foreground operation.
		// A deliberate eviction is normal; only outcome=applied is a checkpoint.
		const status = outcome === "error" || outcome === "timeout" ? "error" : outcome === "unknown" ? "unknown" : "ok";
		const finishedAt = performance.now();
		this.writer.append(span);
		const attributes: TraceAttributes = {
			"pi.compaction.outcome": outcome,
			"pi.compaction.request_starts": requests,
			"pi.compaction.usage_reports": reports,
			"pi.compaction.usage_complete": requests > 0 && requests === reports,
			...(reports ? { "pi.compaction.reported_tokens": tokens } : {}),
			...(readyAt !== undefined ? { "pi.compaction.generation_ms": readyAt - startedAt } : {}),
			...(this.metrics ? { "pi.compaction.sequence": this.sequence } : {}),
		};
		this.writer.append({ ...span, kind: "span_end", timestamp: new Date().toISOString(), status, durationMs: finishedAt - startedAt, attributes });
		if (this.metrics) {
			this.metrics["pi.compaction.precompute_span_id"] = span.spanId;
			if (takeAt !== undefined) {
				this.metrics["pi.compaction.wait_ms"] = Math.max(0, (readyAt ?? finishedAt) - takeAt);
				if (readyAt !== undefined) this.metrics["pi.compaction.lead_ms"] = Math.max(0, takeAt - readyAt);
			}
		}
	}

	end(event: any, outcome: CompactionOutcome, ctx?: ExtensionContext): TraceAttributes {
		const metrics = this.metrics ?? {};
		const applied = outcome === "compacted" && !event.fromExtension && event.compactionEntry?.details?.precomputed === true;
		let after = outcome === "compacted" || outcome === "deferred" ? finiteNumber(event.estimatedTokensAfter) : undefined;
		if (this.candidate?.selected) this.finishCandidate(applied ? "applied" : "not_committed");
		if (outcome === "deferred" && typeof event.entryId === "string" && event.entryId.length > 0) {
			metrics["pi.compaction.offload_entry_digest"] = opaqueDigest(`${this.session.sessionId}\0${event.entryId}`);
		} else if (outcome === "cancelled" && event.reason === "threshold" && this.anchor && ctx) {
			const offload = legacyOffload(ctx, this.anchor);
			if (offload) {
				outcome = "deferred";
				after = finiteNumber(offload.estimatedTokensAfter);
				this.finishCandidate("offload");
			}
		}
		if (outcome === "deferred") metrics["pi.compaction.offload_deferred"] = true;
		if (after !== undefined) metrics["pi.compaction.estimated_tokens_after"] = after;
		this.metrics = undefined;
		return { ...metrics, "pi.compaction.outcome": outcome, "pi.compaction.precomputed": applied };
	}

	shutdown(): TraceAttributes {
		this.finishCandidate("shutdown");
		return this.metrics ?? {};
	}
}
