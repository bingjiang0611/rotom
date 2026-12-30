import { describe, expect, it } from "vitest";
import { CmMetrics, cmReceiptFromUsage, summarizeCmMetrics, type CmRun } from "../src/cm-metrics.ts";

const done = (input: number, cacheRead = 0, cacheWrite = 0, output = 10) => ({
	type: "done" as const, message: { usage: { input, cacheRead, cacheWrite, output, reasoning: 3, cost: { total: 0 } } },
});

describe("context manager calibration", () => {
	it("ends task time at the business verdict without cutting off a later background receipt", () => {
		let now = 30;
		const m = new CmMetrics(() => now);
		const background = m.start("background");
		now = 80;
		m.markJudged();
		now = 105;
		background.event(done(30, 15));
		now = 220;
		m.markJudged();
		m.finish("pass");
		expect(m.snapshot().wallMs).toBe(50);
		expect(m.snapshot().attempts[0].totalInput).toBe(45);
		expect(() => m.start("main")).toThrow();
	});
	it("weights by input tokens, deduplicates task and terminal receipts, and omits content", () => {
		let t = 0;
		const meter = new CmMetrics(() => t);
		const first = meter.start("main");
		t = 40;
		first.event({ type: "thinking_start" });
		first.event({ type: "text_delta", delta: "" });
		t = 90;
		first.event({ type: "thinking_delta", delta: "PRIVATE_THOUGHT" });
		t = 350;
		first.event({ type: "text_delta", delta: "PRIVATE_TEXT" });
		first.event(done(100, 900));
		first.event(done(110, 930));
		first.fail();
		const second = meter.start("summary");
		t = 410;
		second.event({ type: "toolcall_delta", delta: "PRIVATE_ARGS" });
		second.receipt({ cacheRead: 0 });
		second.event(done(80, 0, 20));
		t = 500;
		meter.finish("pass");
		const run = meter.snapshot();
		expect(JSON.stringify(run)).not.toContain("PRIVATE");
		expect(run.attempts[0]).toMatchObject({ ttftMs: 90, firstDelta: "thinking", firstTextMs: 350 });
		expect(run.attempts[1]).toMatchObject({ ttftMs: 60, firstDelta: "toolcall", firstTextMs: null });
		const report = summarizeCmMetrics([run, JSON.parse(JSON.stringify(run))]);
		expect(report).toMatchObject({
			tasks: 1, valid: 1, passed: 1, correctness: 1, wallMs: { count: 1, median: 500 },
			main: { attempts: 1, cacheHitRate: 0.9, ttftMs: { count: 1, median: 90 } },
			all: {
				attempts: 2, covered: 2, input: 180, cacheRead: 900, cacheWrite: 20,
				uncachedIncludingWrites: 200, totalInput: 1_100, output: 20, cost: null,
				ttftMs: { count: 2, min: 60, median: 75, max: 90, p95: null },
				firstTextMs: { count: 1, median: 350 },
			},
		});
		expect(report.all.cacheHitRate).toBeCloseTo(0.8182, 4);
	});

	it("keeps absent cache counters unknown even if the SDK normalized them to zero", () => {
		const meter = new CmMetrics();
		meter.start("main").event(done(100, 900));
		const other = meter.start("background");
		other.event(done(80, 0, 20));
		meter.finish("pass");
		const partial = meter.snapshot();
		expect(summarizeCmMetrics([partial]).all).toMatchObject({
			attempts: 2, covered: 1, input: null, cacheRead: null, cacheHitRate: null, totalInput: 1100,
			known: { input: 100, cacheRead: 900, cacheWrite: 0, cacheHitRate: 0.9 },
		});
		other.receipt({ cacheRead: 0 });
		expect(summarizeCmMetrics([meter.snapshot()]).all.covered).toBe(2);
		expect(summarizeCmMetrics([partial]).all.covered).toBe(1);
	});

	it("tracks each retry and both overlapping requests without summing task wall time", () => {
		let t = 1000;
		const meter = new CmMetrics(() => t);
		const retrySource = meter.start("main");
		t += 10;
		retrySource.event({ type: "error", reason: "error", error: { usage: done(80, 20).message.usage, errorMessage: "PRIVATE" } });
		t += 30;
		const retry = meter.start("main", retrySource);
		const background = meter.start("background");
		t += 10;
		retry.event({ type: "text_delta", delta: "PRIVATE" });
		retry.event(done(70, 30));
		t += 10;
		meter.finish("pass");
		t += 100;
		background.event(done(60, 40));
		const run = meter.snapshot();
		expect(run.wallMs).toBe(60);
		expect(run.attempts[1]).toMatchObject({ ttftMs: 10, includingRetriesMs: 50 });
		expect(summarizeCmMetrics([run])).toMatchObject({
			main: { attempts: 2, retries: 1, errors: 1, totalInput: 200 },
			all: { attempts: 3, retries: 1, errors: 1, totalInput: 300, ttftMs: { count: 1 } },
		});
	});

	it("preserves missing / invalid receipts and never invents TTFT for stream starts", () => {
		const meter = new CmMetrics();
		meter.start("main").fail();
		const truncated = meter.start("summary");
		truncated.event({ type: "text_start" });
		truncated.event({ type: "error", reason: "aborted", error: done(0, 0, 0, 0).message });
		meter.start("summary").event(done(-10, 90));
		meter.start("unknown").event(done(10, Number.NaN));
		meter.finish("invalid");
		expect(summarizeCmMetrics([meter.snapshot()])).toMatchObject({
			valid: 0, correctness: null, wallMs: { count: 0, median: null },
			all: { attempts: 4, covered: 0, cacheHitRate: null, totalInput: null, cost: null, ttftMs: { count: 0, median: null } },
		});
	});

	it("uses only verified prices, with separate subtotals by currency, and no placeholder zero", () => {
		const meter = new CmMetrics();
		const m = meter.start("main");
		m.event({ type: "done", message: { usage: { ...done(90, 10).message.usage, cost: { total: 0.25, totalFromProvider: true } } } });
		const bg = meter.start("background");
		bg.event({ type: "done", message: { usage: { ...done(90, 10).message.usage, cost: { total: 3 } } } });
		meter.finish("pass");
		expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({ cost: null, priced: 1, subtotals: { USD: 0.25 } });
		bg.receipt({ cost: { amount: 2, unit: "USD", basis: "estimated" } });
		const run = meter.snapshot();
		expect(summarizeCmMetrics([run]).all.cost).toEqual({ unit: "USD", basis: "mixed", amount: 2.25 });
		const q = new CmMetrics();
		const attempt = q.start("main");
		attempt.event(done(90, 10));
		attempt.receipt({ cost: { amount: 1, unit: "Cr", basis: "reported" } });
		q.finish("pass");
		expect(summarizeCmMetrics([run, q.snapshot()]).all).toMatchObject({ cost: null, priced: 3, subtotals: { USD: 2.25, Cr: 1 } });
	});

	it("separates business verdicts from non-runs, timeouts and provider errors", () => {
		const rows: CmRun[] = [];
		for (const status of ["pass", "fail", "invalid", "provider-error", "timeout", "not-run"] as const) {
			const meter = new CmMetrics();
			if (status !== "not-run") meter.start("main").event(done(8, 2));
			meter.finish(status);
			rows.push(meter.snapshot());
		}
		const report = summarizeCmMetrics(rows);
		expect(report).toMatchObject({
			tasks: 6, attempted: 5, passed: 1, valid: 2, correctness: 0.5, successPerAttempt: 0.2,
			wallMs: { count: 2 }, all: { attempts: 5, totalInput: 50 },
			statuses: { pass: 1, fail: 1, invalid: 1, "provider-error": 1, timeout: 1, "not-run": 1 },
		});
		expect(() => summarizeCmMetrics([...rows, { ...rows[0], status: "fail" }])).toThrow(/conflict/i);
		expect(summarizeCmMetrics([])).toMatchObject({ correctness: null, successPerAttempt: null, all: { totalInput: null, cost: null } });
	});
});

describe("adapter metering at the receipt boundary", () => {
	it("uses one input count per protocol, preserving missing vs explicit zero", () => {
		const completions = {
			prompt_tokens: 80, completion_tokens: 13, completion_tokens_details: { reasoning_tokens: 3 },
			prompt_cache_hit_tokens: 10, cached_tokens: 10, prompt_tokens_details: { cached_tokens: 10 },
			prompt: "PRIVATE",
		};
		expect(cmReceiptFromUsage("openai-completions", completions)).toMatchObject({
			totalInput: 80, input: 70, cacheRead: 10, cacheWrite: 0, output: 13,
		});
		expect(JSON.stringify(cmReceiptFromUsage("openai-completions", completions))).not.toContain("PRIVATE");
		expect(cmReceiptFromUsage("openai-codex-responses", {
			input_tokens: 80, output_tokens: 13, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 },
		})).toMatchObject({ totalInput: 80, input: 65, cacheRead: 10, cacheWrite: 5, output: 13 });
		expect(cmReceiptFromUsage("google-interactions", {
			total_input_tokens: 80, total_cached_tokens: 0, total_output_tokens: 10, total_thought_tokens: 3,
		})).toMatchObject({ totalInput: 80, input: 80, cacheRead: 0, cacheWrite: 0, output: 13 });
		const gross = { prompt_tokens: 80, completion_tokens: 13 };
		for (const malformed of [{}, { cached_tokens: -1 }, { cached_tokens: 90 }, { cached_tokens: "0" }]) {
			const meter = new CmMetrics();
			const attempt = meter.start("main");
			attempt.event(done(80, 0, 0, 13));
			attempt.receipt(cmReceiptFromUsage("qoder", { ...gross, prompt_tokens_details: malformed }));
			meter.finish("pass");
			expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({ totalInput: 80, covered: 0, cacheRead: null, cacheHitRate: null });
		}
		expect(cmReceiptFromUsage("unsupported", completions)).toEqual({});
		expect(cmReceiptFromUsage("qoder", null)).toEqual({});
	});

	it("counts Qoder credits only for complete billable requests, separately from dollars", () => {
		const meter = new CmMetrics();
		for (const [fields, completed] of [
			[{ credits: 1.1, billable: true }, true],
			[{ credits: 2.2, billable: false }, true],
			[{ credits: 3.3, billable: true }, false],
			[{ credits: 4.4 }, true],
			[{ credits: Number.NaN, billable: true }, true],
		] as const) {
			const attempt = meter.start("main");
			const raw = cmReceiptFromUsage("qoder", { prompt_tokens: 100, completion_tokens: 10, ...fields });
			attempt.receipt(raw);
			attempt.receipt(raw);
			if (completed) attempt.event(done(100));
			else attempt.fail();
		}
		meter.finish("provider-error");
		const report = summarizeCmMetrics([meter.snapshot()]);
		expect(report.all).toMatchObject({
			cost: null, priced: 2, nonBillable: 1, subtotals: { Cr: 1.1 }, attempts: 5, totalInput: 500,
		});
	});

	it("rejects a conflicting price and mismatched gross tokens without inflating totals", () => {
		const meter = new CmMetrics();
		const a = meter.start("main");
		a.receipt({ cost: { unit: "Cr", basis: "reported", amount: 1 } });
		a.receipt({ cost: { unit: "Cr", basis: "reported", amount: 2 }, totalInput: 88 });
		a.event(done(120, 10));
		meter.finish("fail");
		expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({
			cost: null, covered: 0, totalInput: null, cacheHitRate: null,
		});
	});

	it("keeps P95 unavailable before 20 samples and tracks incomplete requests separately", () => {
		let t = 0;
		const runs: CmRun[] = [];
		for (let j = 1; j <= 20; j++) {
			const meter = new CmMetrics(() => t);
			const main = meter.start("main");
			t += j;
			main.event({ type: "text_delta", delta: "x" });
			main.event(done(100, 100));
			if (j === 1) meter.start("summary");
			meter.finish("pass");
			runs.push(meter.snapshot());
		}
		const report = summarizeCmMetrics(runs);
		expect(report.wallMs).toMatchObject({ count: 20, median: 10.5, min: 1, max: 20, p95: 19 });
		expect(report.main.ttftMs).toEqual(report.wallMs);
		expect(report.all).toMatchObject({ attempts: 21, covered: 20, pending: 1, cacheRead: null, output: null });
		expect(summarizeCmMetrics(runs.slice(1)).wallMs.p95).toBeNull();
	});
});

it("separates whitespace generation from first visible text and aggregates first delta classes", () => {
	let t = 0;
	const meter = new CmMetrics(() => t);
	const a = meter.start("main");
	t = 2;
	a.event({ type: "text_delta", delta: " " });
	t = 3;
	a.event({ type: "text_delta", delta: "answer" });
	a.event(done(50));
	meter.start("main").fail();
	meter.finish("pass");
	expect(summarizeCmMetrics([meter.snapshot()]).main).toMatchObject({
		ttftMs: { count: 1, median: 2 }, firstTextMs: { count: 1, median: 3 },
		firstDeltaCounts: { thinking: 0, text: 1, toolcall: 0 },
	});
});

it("keeps malformed raw and conflicting normalized counters unknown", () => {
	const meter = new CmMetrics();
	const r = meter.start("main");
	r.receipt(cmReceiptFromUsage("openai-completions", { prompt_tokens: 100, completion_tokens: -3, cached_tokens: 70 }));
	r.event(done(20, 80));
	meter.finish("invalid");
	expect(summarizeCmMetrics([meter.snapshot()]).all).toMatchObject({ totalInput: 100, cacheRead: null, output: null });
});
