import { describe, expect, it } from "vitest";
import { baselineSentinel, wilsonInterval } from "../src/loop/baseline-sentinel.ts";
import type { GateHistoryRecord } from "../src/loop/gate-history.ts";

const rec = (over: Partial<GateHistoryRecord>): GateHistoryRecord => ({
	schema: "rotom-loop-gate-history/v1", recordedAt: "2026-12-01T00:00:00.000Z", runId: "r", model: { provider: "qoder", model: "dfmodel" },
	repeats: 5, candidateCommit: "c", baselineProduct: "product:ff", candidateProduct: "c", caseId: "behavior-scoped-read", role: "control",
	caseVersion: "0123456789ab", servedModel: "auto", verdict: "held", pairs: 5, baselinePass: 5, candidatePass: 5, artifacts: "a", ...over,
});

describe("wilson interval", () => {
	it("stays inside [0,1] at the extremes", () => {
		expect(wilsonInterval(5, 5)).toEqual({ low: expect.any(Number), high: 1 });
		expect(wilsonInterval(0, 5)!.low).toBe(0);
		expect(wilsonInterval(0, 0)).toBeNull();
	});
});

describe("baseline sentinel", () => {
	it("flags only the week whose baseline pass rate leaves the pooled band", () => {
		// Six weeks of 4 perfect runs, then one week the baseline mostly fails.
		const good = ["11-05", "11-12", "11-19", "11-26", "12-03", "12-10"].flatMap((day, w) =>
			Array.from({ length: 4 }, (_, i) => rec({ runId: `g${w}-${i}`, recordedAt: `2026-${day}T00:00:00.000Z`, baselinePass: 5 })));
		const bad = Array.from({ length: 4 }, (_, i) => rec({ runId: `b-${i}`, recordedAt: "2026-12-17T00:00:00.000Z", baselinePass: 1 }));
		const [group] = baselineSentinel([...good, ...bad]);
		expect(group.shifted).toBe(true);
		expect(group.weeks.filter((w) => w.outOfBand === true).map((w) => w.week)).toEqual(["2026-W51"]);
		expect(group.weeks.filter((w) => w.outOfBand === false).length).toBe(6);
		expect(group.servedModels).toEqual(["auto"]);
	});

	it("keeps case versions and frozen baselines apart, and only the baseline arm", () => {
		const records = [
			rec({ recordedAt: "2026-11-05T00:00:00.000Z", caseVersion: "aaaaaaaaaaaa" }),
			rec({ recordedAt: "2026-11-12T00:00:00.000Z", caseVersion: "bbbbbbbbbbbb" }),
			rec({ recordedAt: "2026-11-12T00:00:00.000Z", baselineProduct: "product:ee" }),
			rec({ recordedAt: "2026-11-12T00:00:00.000Z", role: "reproduced" }),
		];
		const groups = baselineSentinel(records);
		expect(groups.length).toBe(3);
		expect(groups.map((g) => g.caseId + ":" + g.caseVersion + ":" + g.baselineProduct).sort()).toEqual(["behavior-scoped-read:0123456789ab:product:ee", "behavior-scoped-read:aaaaaaaaaaaa:product:ff", "behavior-scoped-read:bbbbbbbbbbbb:product:ff"].sort());
	});

	it("does not flag a thin week and reports no shift when there is one week", () => {
		const records = [rec({ recordedAt: "2026-11-05T00:00:00.000Z", pairs: 2, baselinePass: 0 })];
		const [group] = baselineSentinel(records);
		expect(group.weeks[0].outOfBand).toBeNull();
		expect(group.shifted).toBe(false);
	});
});
