import { realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readTraceTail } from "../rotom/extensions/observability/dashboard.mjs";

const foreground = "pi.session.compaction";
const background = `${foreground}.precompute`;

// Report observed events, never infer that a missing span was a cache miss or a discard.
export function compactionReport({ records, partial, parseErrors }) {
	const before = new Map();
	const checks = [];
	const offloads = new Set();
	const candidates = [];
	for (const record of records) {
		if (record.name !== foreground && record.name !== background) continue;
		const a = record.attributes ?? {};
		const key = `${record.traceId}:${record.spanId}`;
		if (record.kind === "span_start") {
			before.set(key, a["pi.compaction.tokens_before"]);
			continue;
		}
		const tokensBefore = before.get(key) ?? null;
		if (record.name === background) {
			candidates.push({
				id: record.spanId, outcome: a["pi.compaction.outcome"] ?? "unknown",
				generationMs: a["pi.compaction.generation_ms"] ?? null, tokensBefore,
				reportedTokens: a["pi.compaction.reported_tokens"] ?? null,
				usageComplete: a["pi.compaction.usage_complete"] ?? null,
			});
		} else {
			const deferred = a["pi.compaction.offload_deferred"] === true;
			// Same entry may defer multiple checks, including after a session reload.
			// Legacy traces marked only a newly observed offload and have no digest.
			if (deferred) offloads.add(a["pi.compaction.offload_entry_digest"] ?? key);
			checks.push({
				status: deferred ? "offload" : record.status,
				outcome: a["pi.compaction.outcome"] ?? (deferred ? "deferred" : null),
				candidateId: a["pi.compaction.precompute_span_id"] ?? null,
				durationMs: record.durationMs ?? null, waitMs: a["pi.compaction.wait_ms"] ?? null,
				leadMs: a["pi.compaction.lead_ms"] ?? null, tokensBefore,
				estimatedTokensAfter: a["pi.compaction.estimated_tokens_after"] ?? null,
			});
		}
	}
	const discarded = candidates.filter(({ outcome }) => outcome !== "applied" && outcome !== "unknown");
	const reported = discarded.flatMap(({ reportedTokens }) => reportedTokens ?? []);
	return {
		partial, parseErrors,
		observedOffloads: offloads.size,
		discarded: discarded.length,
		discardedReportedTokens: reported.length ? reported.reduce((a, b) => a + b) : null,
		discardedIncompleteUsage: discarded.filter(({ usageComplete }) => usageComplete !== true).length,
		checks, candidates,
	};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	const path = process.argv[2];
	if (process.argv.length !== 3 || !path.endsWith(".trace.jsonl") || basename(dirname(path)) !== "observability") {
		throw new Error("用法：node scripts/compaction-metrics.mjs <会话目录>/observability/<会话名>.trace.jsonl");
	}
	const root = await realpath(dirname(dirname(path)));
	const trace = await readTraceTail(root, resolve(root, "observability", basename(path)));
	console.log(JSON.stringify(compactionReport(trace), null, 2));
}
