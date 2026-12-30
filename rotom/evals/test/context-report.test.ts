import { describe, expect, it } from "vitest";
import { CmMetrics } from "../src/cm-metrics.ts";
import { CM_ROUTES } from "../src/cm-transport.ts";
import { aggregate, analyze, cacheBounds, compareRoute, priceKnown, type MatrixRow } from "../src/context-report.ts";
import { renderReport } from "../src/context-table.ts";

function row(arm: string, rep = 1, status = "pass", inputs = [1, 9]) {
	const t = new CmMetrics(() => 10);
	const main = t.start("main");
	main.event({ type: "toolcall_delta", delta: "{" });
	main.receipt({ input: inputs[0], cacheRead: inputs[1], cacheWrite: 0, output: 2 });
	main.event({ type: "done" });
	t.finish(status as "pass");
	const run = t.snapshot();
	run.wallMs = 800;
	const build = arm === "baseline" ? "a" : "b";
	return { schema: 1, code: build.repeat(40), fork: build.repeat(64), lock: build.repeat(64),
		route: CM_ROUTES[0], routed: [CM_ROUTES[0].id], thresholds: [32000], id: "mixed-pressure",
		arm, repetition: rep, fixtureDigest: "e".repeat(64), stats: {
			window: 272000, verified: 1, attempts: 1, main: 1, prefixes: [null], statuses: [200],
			errors: 0, accountingFailed: false, mismatch: false, aborted: 0,
		}, run, firstActions: [], compactions: [], candidates: [], checks: { finalArtifacts: status === "pass" },
		observed: { offloads: 0, estimatedReleased: 0, recalled: 0, recallErrors: 0, recallImages: 0, recallChars: 0 },
		duplicateWrites: 0, activity: { writes: 1, effects: 1, duplicateEffects: 0 },
	} as unknown as MatrixRow;
}

describe("context evaluation report", () => {
	it("prices only the pinned route and complete attempts, selects tiers per request and preserves signed totals", () => {
		const item = row("A");
		const rates = { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 };
		const card = { date: "2026-12-30", provider: item.route.provider, model: item.route.id, currency: "USD",
			commits: [item.code!], rates, tiers: [{ ...rates, inputTokensAbove: 10, input: 16 }] };
		const a = item.run.attempts[0];
		item.run.attempts.push({ ...a, totalInput: 11, input: 2 }, { ...a, cacheRead: null },
			{ ...a, cost: { basis: "reported", unit: "USD", amount: 2 } });
		const [priced] = priceKnown([item], card);
		const charges = priced.run.attempts.map(c => c.cost?.amount);
		expect(charges[0]).toBeCloseTo((8 + 80 + 9 * 0.4) / 1e6, 12);
		expect(charges[1]).toBeCloseTo((32 + 80 + 9 * 0.4) / 1e6, 12);
		expect(charges.slice(2)).toEqual([undefined, 2]);
		expect(aggregate([priced]).metrics.all.cost).toBeNull();
		expect(a.cost).toBeNull();
		expect(() => priceKnown([item], { ...card, commits: [] })).toThrow();
		expect(() => priceKnown([item], { ...card, rates: { ...rates, input: 0 } })).toThrow();
		expect(() => priceKnown([item], { ...card, provider: "unrelated" })).toThrow();
	});
	it("pairs by scenario and repetition, keeping equivalent failed tasks and unmatched attempts separate", () => {
		const rows = [row("A"), row("B"), row("C"), row("baseline"), row("final", 1, "fail"), row("final", 2)];
		const report = compareRoute(rows);
		expect(report.validated.final.metrics.valid).toBe(2);
		expect(report.paired.final.metrics.valid).toBe(1);
		expect(report.paired.final.metrics.passed).toBe(0);
		expect(report.paired.A.metrics.passed).toBe(1);
		expect(report.fullPairs).toBe(false);
		expect(report.versions.bothPassed).toBe(0);
	});
	it("does not drop the expense of a retry or infer a missing cache split from a successful replacement", () => {
		const first = row("B", 1, "timeout"), retry = row("B");
		first.run.attempts[0].cacheRead = null;
		const report = compareRoute([row("A"), first, retry, row("C")]);
		expect(report.paired.B.metrics.all.attempts).toBe(1);
		expect(report.all.B.metrics.attempted).toBe(2);
		expect(report.all.B.metrics.all.cacheHitRate).toBeNull();
		expect(report.all.B.metrics.all.known.cacheRead).toBe(9);
		expect(report.all.B.metrics.all.cost).toBeNull();
		expect(report.all.B.metrics.statuses.timeout).toBe(1);
	});
	it("rejects mismatched builds, task digests, windows and duplicate scored slots", () => {
		const b = row("B");
		for (const mistake of [{ fork: "d".repeat(64) }, { code: "e".repeat(40) }, { fixtureDigest: "a".repeat(64) },
			{ stats: { ...b.stats!, window: 10 } }, { thresholds: [900] }, { route: CM_ROUTES[1] }]) {
			expect(() => compareRoute([row("A"), { ...b, ...mistake }])).toThrow();
		}
		expect(() => compareRoute([row("A"), row("A")])).toThrow();
		expect(compareRoute([b, b]).all.B.metrics.valid).toBe(1);
	});
	it("does not claim a complete matrix after just one scenario", () => {
		const rows = ["A", "B", "C", "baseline", "final"].flatMap(arm => Array.from({ length: 5 }, (_, i) => row(arm, i + 1)));
		expect(compareRoute(rows).fullPairs).toBe(false);
		expect(analyze(rows).scenarios["mixed-pressure"].fullPairs).toBe(true);
		expect(renderReport(analyze(rows))).toContain("开始时间未知");
	});
	it("keeps independent version and policy builds separate and requires one stable identity within each", () => {
		const f = { ...row("final"), code: "f".repeat(40), resourceDigest: "a".repeat(64) };
		const group = [row("baseline"), f, row("A"), row("B"), row("C")];
		const r = compareRoute(group);
		expect(Object.keys(r.builds).sort()).toEqual(["baseline", "final", "strategies"]);
		expect(r.versions.count).toBe(1);
		expect(r.first.count).toBe(1);
		expect(() => compareRoute([...group, { ...row("final", 2), code: f.code, resourceDigest: "e".repeat(64) }])).toThrow();
	});
	it("counts a task which violated several action constraints once even when its files are correct", () => {
		const a = row("A", 1, "fail");
		a.checks = { finalArtifacts: true, withinScope: false, exactWrites: false };
		const b = row("A", 2, "fail");
		b.checks = { finalArtifacts: false, withinScope: true, exactWrites: true };
		const summary = aggregate([a, b, row("A", 3)]).recovery;
		expect(summary).toMatchObject({ actionViolations: 1, correctArtifacts: 2, scoredActions: 3 });
	});
	it("reports unmatched results and avoids treating a positive-hit subset as the full population", () => {
		const a = row("A"), b = row("B", 1, "fail"), c = row("C", 1, "timeout");
		a.startedUtc = 12345678;
		const text = renderReport(analyze([a, b, c]));
		expect(text).toContain("未配对");
		expect(text).toContain("0/1 0%");
		expect(text).not.toMatch(/null|undefined| \| \/\//);
		const r = row("B");
		r.run.attempts.push({ ...r.run.attempts[0], cacheRead: null, input: null });
		expect(cacheBounds(aggregate([r]).metrics.main)).toEqual({ min: 0.45, max: 0.95, missing: 10 });
		r.run.attempts[1].totalInput = null;
		expect(cacheBounds(aggregate([r]).metrics.main)).toBeNull();
	});
	it("requires complete Qoder billing receipts for the whole batch, without imputing a price to main requests", () => {
		const v = row("A");
		v.route = CM_ROUTES[2];
		v.routed = [v.route.id];
		v.credits = { reported: 1, nonBillable: 0, credits: 0.51, unknown: 0 };
		const group = aggregate([v]).metrics;
		expect(group.all.cost).toEqual({ unit: "Cr", amount: 0.51, basis: "reported" });
		expect(group.main.cost).toBeNull();
		v.credits.unknown++;
		expect(aggregate([v]).metrics.all.cost).toBeNull();
	});
	it("exposes traffic before and after a release and never averages overlapping five-request windows as charges", () => {
		const v = row("C");
		v.compactions = [{ mainBefore: 1, reason: "threshold", outcome: "deferred", before: 99, after: 30, ms: 5 }];
		const sample = v.run.attempts[0];
		v.run.attempts.push({ ...sample, totalInput: 4, cacheRead: 3 });
		const g = aggregate([v]);
		expect(g.followup[0]).toMatchObject({ previous: 10, first: 4, window: { attempts: 1, totalInput: 4 } });
		expect(g.metrics.all.totalInput).toBe(14);
	});
	it("measures one prefix transition per task and request even when a threshold check repeats", () => {
		const a = row("A");
		a.observed!.offloads = 1;
		const check = { mainBefore: 1, reason: "threshold", outcome: "deferred", before: 40000, after: 12000, ms: 5 };
		a.compactions = [check, { ...check, ms: 3 }];
		const b = row("A", 2);
		b.compactions = [check];
		const report = aggregate([a, b]);
		expect(report.recovery.deferred).toBe(3);
		expect(report.recovery.waitPerTaskMs.max).toBe(8);
		expect(report.followup).toHaveLength(2);
		expect(report.followup.every(f => f.first === null && f.header === null)).toBe(true);
	});
	it("separates mixed-pressure offload and compaction windows without inventing prefix evidence", () => {
		const a = row("A");
		const check = { mainBefore: 1, reason: "threshold", outcome: "deferred", before: 40000, after: 12000, ms: 5 };
		a.compactions = [check, { ...check, ms: 3 }];
		const b = row("B");
		b.compactions = [{ ...check, outcome: "background" }];
		const text = renderReport(analyze([a, b, row("C")]));
		expect(text).toContain("| A | 推迟 | 1 | 无数据 | 未知 | 10 [10–10] | 未知 |");
		expect(text).toContain("| B | 摘要 | 1 | 无数据 | 未知 | 10 [10–10] | 未知 |");
	});
	it("charges discarded generation once, separates an actual release from a stale deferred check and locates next input", () => {
		const r = row("C");
		r.observed!.offloads = 1;
		r.observed!.estimatedReleased = 300;
		r.compactions = [0, 1].map(mainBefore => ({ mainBefore, reason: "threshold", outcome: "deferred", ms: 5, before: 600, after: 300 }));
		r.candidates = [{ reason: "offload", requests: 2, reports: 1, reportedTokens: 65, generationMs: 98, waitMs: null }];
		r.stats!.prefixes[0] = { header: false, changed: 3 };
		const report = aggregate([r]);
		expect(report.recovery).toMatchObject({ offloads: 1, released: 300, deferred: 2, adopted: 0, discarded: 1 });
		expect(report.dispositions.offload).toEqual({ count: 1, requests: 2, reports: 1, tokens: 65 });
		expect(report.metrics.all.attempts).toBe(1);
		expect(report.followup[0]).toMatchObject({ changed: 3, window: { attempts: 1, totalInput: 10 } });
	});
});
