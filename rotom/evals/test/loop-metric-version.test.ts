/**
 * The north-star definition version. Numbers from different detectors are not comparable, so a
 * weekly record carries the version that produced it and a cross-week comparison refuses to mix
 * two versions (or an unknown one). These offline tests lock that behavior and lock the version
 * to the detectors themselves: a detector change with no version bump fails here.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareMetricVersions, detectorFingerprint, METRIC_VERSION_HISTORY, metricVersionOf, NORTH_STAR_METRIC_FINGERPRINT, NORTH_STAR_METRIC_VERSION, UNKNOWN_METRIC_VERSION } from "../src/loop/metric-version.ts";
import { latestWeeklyRecords, weeklyRecord, writeWeeklyRecord } from "../src/loop/records.ts";
import { parseGateManifest, type GateCase } from "../src/loop/gate.ts";
import { buildStatus, parseWeeklySnapshot, renderStatus } from "../src/loop/status.ts";

const tuned: GateCase = { suite: "cases/x.eval.ts", caseId: "tuned-case", role: "reproduced", enableEnv: "ROTOM_EVAL_X", caseEnv: "ROTOM_EVAL_X_CASE", repeatsEnv: "ROTOM_EVAL_X_REPEATS", ledger: "L-2026-11-24-example", repeats: 3, reproduction: [{ model: "qoder/dfmodel", detail: "fixture", verdict: "reproduced" }] };
const manifest = parseGateManifest(JSON.stringify({ schema: "rotom-loop-gate/v1", model: { provider: "qoder", model: "dfmodel" }, repeats: 3, cases: [tuned] }));
const now = new Date("2026-12-12T00:00:00Z");

describe("metric definition version", () => {
	it("locks the version to the detectors: a detector change with no new version fails", () => {
		// Pinned fingerprint of every detector tunable. If this fails, a detector changed: add a new
		// METRIC_VERSION_HISTORY entry, bump NORTH_STAR_METRIC_VERSION and pin the new fingerprint.
		expect(detectorFingerprint()).toBe(NORTH_STAR_METRIC_FINGERPRINT);
		expect(METRIC_VERSION_HISTORY.at(-1)?.version).toBe(NORTH_STAR_METRIC_VERSION);
		// The historical versions are distinct labels; the current one is the last.
		expect(METRIC_VERSION_HISTORY.map((entry) => entry.version)).toEqual(["v2.0", "v2.1", "v2.2", "v2.3"]);
	});

	it("treats a missing or empty field as unknown, never as a known version", () => {
		expect(metricVersionOf(undefined)).toBe(UNKNOWN_METRIC_VERSION);
		expect(metricVersionOf("")).toBe(UNKNOWN_METRIC_VERSION);
		expect(metricVersionOf("v2.2")).toBe("v2.2");
	});

	it("compares records of one known definition", () => {
		const result = compareMetricVersions([{ metricVersion: "v2.2" }, { metricVersion: "v2.2" }]);
		expect(result).toEqual({ comparable: true, version: "v2.2", versions: ["v2.2", "v2.2"] });
	});

	it("refuses to compare records across two different definitions", () => {
		const result = compareMetricVersions([{ metricVersion: "v2.1" }, { metricVersion: "v2.2" }]);
		expect(result.comparable).toBe(false);
		if (!result.comparable) expect(result.reason).toContain("different north-star definitions");
	});

	it("refuses to compare when any record's definition is unknown", () => {
		const result = compareMetricVersions([{ metricVersion: "v2.2" }, {}]);
		expect(result.comparable).toBe(false);
		if (!result.comparable) expect(result.reason).toContain("no metric version");
	});

	it("carries the version through a weekly record and refuses a cross-version status read", () => {
		const report = {
			generatedAt: "2026-12-12T00:00:00.000Z",
			metricVersion: "v2.2",
			window: { since: "2026-11-14T00:00:00.000Z" },
			northStar: { overall: [{ turns: 100, v2: 5, v2Per100: 5, sensitivity: { v2Per100: 5 } }], models: [] },
			records: [],
		};
		const evalsRoot = mkdtempSync(join(tmpdir(), "rotom-metric-"));
		writeWeeklyRecord(evalsRoot, weeklyRecord("mac1", report));
		expect(latestWeeklyRecords(evalsRoot)[0]?.metricVersion).toBe("v2.2");
		expect(parseWeeklySnapshot(JSON.stringify({ generatedAt: report.generatedAt, metricVersion: "v2.2", northStar: report.northStar, records: [] }))?.metricVersion).toBe("v2.2");

		const status = buildStatus({
			manifest,
			history: [],
			ledger: [],
			weekly: undefined,
			machines: [
				{ machine: "mac1", per100: 5, turns: 100, reportDate: "2026-12-12", metricVersion: "v2.2" },
				{ machine: "mac3", per100: 6, turns: 100, reportDate: "2026-12-12", metricVersion: "v2.1" },
			],
			now,
		});
		expect(status.metric.comparable).toBe(false);
		expect(renderStatus(status)).toContain("weekly comparison refused:");

		const same = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, machines: [{ machine: "mac1", per100: 5, turns: 100, reportDate: "2026-12-12", metricVersion: "v2.2" }], now });
		expect(same.metric.comparable).toBe(true);
		expect(renderStatus(same)).not.toContain("weekly comparison refused:");
	});
});