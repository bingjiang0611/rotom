import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";

export type CmStatus = "pass" | "fail" | "invalid" | "timeout" | "provider-error" | "not-run";
export type CmKind = "main" | "summary" | "background" | "auxiliary" | "unknown";
type Delta = "thinking" | "text" | "toolcall";
type Price = { amount: number; unit: "USD" | "Cr"; basis: "reported" | "estimated" };

/** input is already net of reads and writes. Supply totalInput when only the gross count is known. */
export type CmReceipt = {
	input?: number | null; cacheRead?: number | null; cacheWrite?: number | null;
	totalInput?: number | null; output?: number | null;
	cost?: Price | null; billable?: boolean | null;
};

type CmEvent = {
	type: AssistantMessageEvent["type"];
	delta?: string;
	reason?: string;
	message?: { usage?: Partial<Omit<Usage, "cost">> & { cost?: Partial<Usage["cost"]> } };
	error?: CmEvent["message"] & { errorMessage?: string };
};

type Sample = {
	kind: CmKind;
	retry: boolean;
	outcome: "pending" | "done" | "error" | "aborted";
	ttftMs: number | null;
	firstDelta: Delta | null;
	firstTextMs: number | null;
	includingRetriesMs: number | null;
	totalInput: number | null;
	output: number | null;
	input: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	cost: Price | null;
	billable: boolean | null;
};
export type CmRun = { runId: string; status: CmStatus; wallMs: number | null; attempts: Sample[] };

function count(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function price(value: Price | null | undefined): Price | null {
	if (!value || !(value.unit === "Cr" || value.unit === "USD") ||
		!(value.basis === "reported" || value.basis === "estimated") ||
		!Number.isFinite(value.amount) || value.amount < 0 || (value.amount === 0 && value.basis === "estimated")) return null;
	return { amount: value.amount, unit: value.unit, basis: value.basis };
}

function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Pass only the final raw usage object, before missing cache counters become SDK zeroes.
 * In particular, an HTTP 200 or a Qoder credit frame alone is not proof of a completed stream.
 */
export function cmReceiptFromUsage(api: string, usage: unknown): CmReceipt {
	const raw = object(usage);
	let total: unknown, read: unknown, written: unknown = 0, output: unknown;
	const receipt: CmReceipt = {};
	if (api === "google-interactions") {
		total = raw.total_input_tokens;
		read = raw.total_cached_tokens;
		const thought = raw.total_thought_tokens ?? 0;
		if (count(raw.total_output_tokens) && count(thought)) output = raw.total_output_tokens + thought;
	} else if (api === "openai-codex-responses" || api === "openai-responses") {
		total = raw.input_tokens;
		const details = object(raw.input_tokens_details);
		read = details.cached_tokens;
		written = details.cache_write_tokens ?? 0;
		output = raw.output_tokens;
	} else if (api === "openai-completions" || api === "qoder") {
		total = raw.prompt_tokens;
		const details = object(raw.prompt_tokens_details);
		read = details.cached_tokens;
		output = raw.completion_tokens;
		if (api === "openai-completions") {
			read ??= raw.prompt_cache_hit_tokens ?? raw.cached_tokens;
			written = details.cache_write_tokens ?? 0;
		} else if (typeof raw.billable === "boolean" && typeof raw.credits === "number" &&
			Number.isFinite(raw.credits) && raw.credits >= 0) {
			receipt.billable = raw.billable;
			receipt.cost = { unit: "Cr", amount: raw.billable ? raw.credits : 0, basis: "reported" };
		}
	}
	if (output !== undefined) receipt.output = count(output) ? output : null;
	if (total !== undefined && !count(total)) receipt.totalInput = null;
	if (count(total)) {
		receipt.totalInput = total;
		if (count(read) && count(written) && read + written <= total) {
			receipt.input = total - read - written;
			receipt.cacheRead = read;
			receipt.cacheWrite = written;
		} else receipt.cacheRead = null;
	}
	return receipt;
}

/** A single transport attempt. No message, delta, reason text, headers, or provider IDs are retained. */
export class CmAttempt {
	private readonly now: () => number;
	private readonly started: number;
	private readonly logicalStart: number;
	private readonly sample: Sample;
	private readonly sdk: CmReceipt = {};
	private readonly explicit: CmReceipt = {};

	constructor(kind: CmKind, now: () => number, retryOf?: CmAttempt) {
		this.now = now;
		this.started = now();
		this.logicalStart = retryOf?.logicalStart ?? this.started;
		this.sample = {
			kind, retry: !!retryOf, outcome: "pending", ttftMs: null, firstTextMs: null, firstDelta: null, includingRetriesMs: null,
			input: null, cacheRead: null, cacheWrite: null, totalInput: null, output: null, cost: null, billable: null,
		};
	}

	/** Optional adapter evidence, including a raw zero cache hit or verified cost. Never add it to SDK usage. */
	receipt(receipt: CmReceipt) {
		for (const key of ["input", "cacheRead", "cacheWrite", "totalInput", "output"] as const) {
			const prior = this.explicit[key];
			const value = receipt[key];
			if (value !== undefined) this.explicit[key] = count(value) && (prior === undefined || value === prior) ? value : null;
		}
		if (receipt.billable !== undefined) {
			const prior = this.explicit.billable;
			this.explicit.billable = prior === undefined || prior === receipt.billable ? receipt.billable : null;
		}
		if (receipt.cost !== undefined) {
			const prior = this.explicit.cost;
			const next = price(receipt.cost);
			this.explicit.cost = prior === undefined || isDeepStrictEqual(prior, next) ? next : null;
		}
	}

	event(event: CmEvent) {
		const s = this.sample;
		if (s.outcome !== "pending") return;
		if (event.type === "done" || event.type === "error") {
			s.outcome = event.type === "done" ? "done" : event.reason === "aborted" ? "aborted" : "error";
			const usage = (event.type === "done" ? event.message : event.error)?.usage;
			if (usage) {
				const { input, output, cacheRead, cacheWrite, cost } = usage;
				// The SDK inserts 0 if a cache field was absent, so a zero needs raw confirmation.
				if (count(input) && count(cacheRead) && count(cacheWrite) && input + cacheRead + cacheWrite > 0) {
					this.sdk.totalInput = input + cacheRead + cacheWrite;
					this.sdk.input = input;
					this.sdk.cacheWrite = cacheWrite;
					if (cacheRead > 0) this.sdk.cacheRead = cacheRead;
				}
				if (count(output) && (output > 0 || this.sdk.totalInput)) this.sdk.output = output;
				if (cost?.totalFromProvider && cost.total !== undefined) {
					this.sdk.cost = { amount: cost.total, unit: "USD", basis: "reported" };
				}
			}
			return;
		}
		if (typeof event.delta !== "string" || !event.delta.length) return;
		const kind = event.type === "text_delta" ? "text" : event.type === "thinking_delta" ? "thinking" :
			event.type === "toolcall_delta" ? "toolcall" : null;
		if (kind === null) return;
		const at = this.now();
		if (s.firstDelta === null) {
			s.firstDelta = kind;
			s.ttftMs = at - this.started;
			s.includingRetriesMs = at - this.logicalStart;
		}
		if (kind === "text" && s.firstTextMs === null && event.delta.trim()) s.firstTextMs = at - this.started;
	}

	/** Safe in a finally clause, even if the provider already emitted its terminal event. */
	fail() {
		if (this.sample.outcome === "pending") this.sample.outcome = "error";
	}

	snapshot(): Sample {
		const { input, cacheRead, cacheWrite = 0, output, totalInput, cost, billable } = { ...this.sdk, ...this.explicit };
		const s = { ...this.sample, output: count(output) ? output : null, cost: price(cost) };
		if (s.cost?.unit === "Cr") {
			if (s.outcome !== "done" || billable === null) s.cost = null;
			else s.billable = billable ?? true;
		}
		if (this.sdk.totalInput !== undefined && this.sdk.totalInput !== totalInput) return s;
		if (count(totalInput)) s.totalInput = totalInput;
		if (this.sdk.cacheRead !== undefined && this.sdk.cacheRead !== cacheRead) return s;
		if (count(input) && count(cacheRead) && count(cacheWrite)) {
			const sum = input + cacheRead + cacheWrite;
			if (count(sum) && (totalInput === undefined || sum === totalInput)) {
				return { ...s, input, cacheRead, cacheWrite, totalInput: sum };
			}
		}
		return s;
	}
}

/**
 * One run per task. Begin exactly once per physical attempt (disable opaque SDK retries).
 * Freeze wall time at the business verdict, then await stragglers before taking the published snapshot.
 */
export class CmMetrics {
	private readonly now: () => number;
	private readonly started: number;
	private readonly runId = randomUUID();
	private readonly requests: CmAttempt[] = [];
	private verdict?: Pick<CmRun, "status" | "wallMs">;
	private judgedAt?: number;

	constructor(now = () => performance.now()) {
		this.now = now;
		this.started = now();
	}

	start(kind: CmKind, retryOf?: CmAttempt): CmAttempt {
		if (this.verdict) throw new Error("Cannot start an attempt after a task verdict");
		if (retryOf && !this.requests.includes(retryOf)) throw new Error("Retry belongs to a different task");
		const attempt = new CmAttempt(kind, this.now, retryOf);
		this.requests.push(attempt);
		return attempt;
	}

	/** Stop the business clock before collecting diagnostics or disposing the product. */
	markJudged() {
		this.judgedAt ??= this.now();
	}

	finish(status: CmStatus) {
		if (this.verdict && this.verdict.status !== status) throw new Error("Conflicting task verdicts");
		this.verdict ??= { status, wallMs: status === "not-run" ? null : (this.judgedAt ?? this.now()) - this.started };
	}

	snapshot(): CmRun {
		if (!this.verdict) throw new Error("Task has no verdict");
		return { runId: this.runId, ...this.verdict, attempts: this.requests.map(request => request.snapshot()) };
	}
}

function distribution(values: readonly (number | null)[]) {
	const sorted = values.filter((n): n is number => n !== null).sort((a, b) => a - b);
	const count = sorted.length;
	const middle = Math.floor(count / 2);
	return {
		count, min: sorted[0] ?? null, max: sorted.at(-1) ?? null,
		median: count === 0 ? null : count % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
		p95: count >= 20 ? sorted[Math.ceil(count * 0.95) - 1] : null,
	};
}

function summarizeAttempts(requests: readonly Sample[], passed: number) {
	let input = 0, cacheRead = 0, cacheWrite = 0, covered = 0;
	let totalInput = 0, totalCovered = 0, output = 0, outputCovered = 0, priced = 0;
	const subtotals: Partial<Record<Price["unit"], number>> = {};
	const bases = new Set<Price["basis"]>();
	const firstDeltaCounts = { thinking: 0, text: 0, toolcall: 0 };
	for (const r of requests) {
		if (r.firstDelta) firstDeltaCounts[r.firstDelta]++;
		if (r.input !== null && r.cacheRead !== null && r.cacheWrite !== null) {
			input += r.input; cacheRead += r.cacheRead; cacheWrite += r.cacheWrite;
			covered++;
		}
		if (r.totalInput !== null) { totalInput += r.totalInput; totalCovered++; }
		if (r.output !== null) { output += r.output; outputCovered++; }
		if (r.cost) {
			const { unit, amount, basis } = r.cost;
			subtotals[unit] = (subtotals[unit] ?? 0) + amount;
			bases.add(basis);
			priced++;
		}
	}
	const attempts = requests.length;
	const full = covered > 0 && covered === attempts;
	const denominator = input + cacheRead + cacheWrite;
	const hitRate = denominator > 0 ? cacheRead / denominator : null;
	const mixedUnits = Object.keys(subtotals).length !== 1;
	const unit = subtotals.Cr !== undefined ? "Cr" : "USD";
	const cost = priced === attempts && !mixedUnits ? {
		unit, amount: subtotals[unit]!, basis: bases.size > 1 ? "mixed" : [...bases][0],
	} : null;
	return {
		attempts, covered, totalCovered, outputCovered, priced, subtotals, cost,
		nonBillable: requests.filter(r => r.billable === false).length,
		costPerSuccess: cost && passed ? cost.amount / passed : null,
		retries: requests.filter(r => r.retry).length,
		errors: requests.filter(r => r.outcome === "error").length,
		aborted: requests.filter(r => r.outcome === "aborted").length,
		pending: requests.filter(r => r.outcome === "pending").length,
		input: full ? input : null, cacheRead: full ? cacheRead : null, cacheWrite: full ? cacheWrite : null,
		uncachedIncludingWrites: full ? input + cacheWrite : null, cacheHitRate: full ? hitRate : null,
		totalInput: attempts && totalCovered === attempts ? totalInput : null,
		output: attempts && outputCovered === attempts ? output : null,
		known: {
			input: covered ? input : null, cacheRead: covered ? cacheRead : null, cacheWrite: covered ? cacheWrite : null,
			denominator: covered ? denominator : null, cacheHitRate: hitRate,
			totalInput: totalCovered ? totalInput : null, output: outputCovered ? output : null,
		},
		firstDeltaCounts,
		ttftMs: distribution(requests.map(r => r.ttftMs)),
		firstTextMs: distribution(requests.map(r => r.firstTextMs)),
		includingRetriesMs: distribution(requests.map(r => r.includingRetriesMs)),
	};
}

/** Pass one provider/model/effort/arm/scenario group at a time. All attempts count toward usage, even failed runs. */
export function summarizeCmMetrics(rows: readonly CmRun[]) {
	const unique = new Map<string, CmRun>();
	for (const row of rows) {
		const prior = unique.get(row.runId);
		if (prior && !isDeepStrictEqual(prior, row)) throw new Error("Conflicting metrics for the same run");
		unique.set(row.runId, row);
	}
	const runs = [...unique.values()];
	const statuses: Record<CmStatus, number> = { pass: 0, fail: 0, invalid: 0, "not-run": 0, "provider-error": 0, timeout: 0 };
	for (const run of runs) statuses[run.status]++;
	const attempts = runs.flatMap(r => r.attempts);
	const valid = statuses.pass + statuses.fail;
	const passed = statuses.pass;
	const attempted = runs.length - statuses["not-run"];
	return {
		tasks: runs.length, statuses, valid, passed, attempted,
		correctness: valid ? passed / valid : null,
		successPerAttempt: attempted ? passed / attempted : null,
		wallMs: distribution(runs.filter(r => r.status === "pass" || r.status === "fail").map(r => r.wallMs)),
		all: summarizeAttempts(attempts, passed),
		main: summarizeAttempts(attempts.filter(a => a.kind === "main"), passed),
	};
}
