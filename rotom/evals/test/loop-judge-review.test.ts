/**
 * The monthly judge review record: what one review found, as aggregate counts only. These offline
 * tests lock the format so CI rejects a malformed or path-carrying record, and check that status
 * counts the days since the last qualifying review and reminds past 31.
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { judgeReviewQualification, latestJudgeReview, parseJudgeReview, readJudgeReviews, type JudgeReview, type JudgeReviewV2 } from "../src/loop/judge-review.ts";
import { parseGateManifest, type GateCase } from "../src/loop/gate.ts";
import { buildStatus, renderStatus } from "../src/loop/status.ts";

const evalsRoot = resolve(import.meta.dirname, "..");
const now = new Date("2026-12-12T00:00:00Z");

/** A sample that clears all three coverage rules: 3 cases, 1 failed run, 2 acting cases. */
const qualifying: JudgeReviewV2 = {
	schema: "rotom-loop-judge-review/v2",
	machine: "mac3",
	reviewedAt: "2026-12-12",
	sampled: 10,
	cases: ["behavior-authorized-follow-through", "behavior-authorized-follow-through", "behavior-authorized-follow-through", "behavior-export-symptom", "behavior-export-symptom", "behavior-export-symptom", "behavior-scoped-read", "behavior-scoped-read", "behavior-scoped-read", "behavior-status-is-not-authorization"],
	passedRuns: 8,
	failedRuns: 2,
	agreed: 9,
	disagreed: 1,
	fixed: "none",
};

/** A record that must stay readable but not reset the reminder: no failed run anywhere to sample. */
const noFailure: JudgeReviewV2 = { ...qualifying, passedRuns: 10, failedRuns: 0, noFailedRunAvailable: true };

const v1: JudgeReview = { schema: "rotom-loop-judge-review/v1", machine: "mac3", reviewedAt: "2026-12-12", sampled: 10, cases: ["behavior-status-is-not-authorization"], agreed: 10, disagreed: 0, fixed: "none" };

const tuned: GateCase = { suite: "cases/x.eval.ts", caseId: "tuned-case", role: "reproduced", enableEnv: "ROTOM_EVAL_X", caseEnv: "ROTOM_EVAL_X_CASE", repeatsEnv: "ROTOM_EVAL_X_REPEATS", ledger: "L-2026-11-24-example", repeats: 3, reproduction: [{ model: "qoder/dfmodel", detail: "fixture", verdict: "reproduced" }] };
const manifest = parseGateManifest(JSON.stringify({ schema: "rotom-loop-gate/v1", model: { provider: "qoder", model: "dfmodel" }, repeats: 3, cases: [tuned] }));

describe("judge review record", () => {
	it("accepts every record committed to this repository", () => {
		// A malformed or path-carrying file must fail here, in CI, not when status reads it.
		const reviews = readJudgeReviews(evalsRoot);
		expect(reviews.length).toBeGreaterThan(0);
		expect(latestJudgeReview(reviews)).toBeDefined();
	});

	it("parses a valid v2 record", () => {
		expect(parseJudgeReview(JSON.stringify(qualifying), "x")).toEqual(qualifying);
	});

	it("parses a v1 record and reads it as not qualifying", () => {
		expect(parseJudgeReview(JSON.stringify(v1), "x")).toEqual(v1);
		expect(judgeReviewQualification(v1)).toEqual({ qualifying: false, reason: "a v1 record has no coverage fields" });
	});

	it("rejects a wrong schema, counts and cases", () => {
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, schema: "v3" }), "x")).toThrow(/schema/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, agreed: 11 }), "x")).toThrow(/agreed \+ disagreed/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, sampled: 0 }), "x")).toThrow(/sampled/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, cases: [] }), "x")).toThrow(/cases/u);
		expect(() => parseJudgeReview("not json", "x")).toThrow(/invalid JSON/u);
	});

	it("rejects v2 counts that do not add up, and a zero failure count with no explanation", () => {
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, passedRuns: 7 }), "x")).toThrow(/passedRuns \+ failedRuns/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, passedRuns: 10, failedRuns: 0 }), "x")).toThrow(/noFailedRunAvailable/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, noFailedRunAvailable: true }), "x")).toThrow(/only for a sample with no failed run/u);
	});

	it("rejects a local path anywhere in the record", () => {
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, fixed: "see /Users/me/notes.md" }), "x")).toThrow(/local path/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...qualifying, cases: ["~/case"] }), "x")).toThrow(/case id/u);
	});
});

describe("judge review coverage", () => {
	it("qualifies a sample with 3 cases, a failed run and a case that asks for work", () => {
		expect(judgeReviewQualification(qualifying)).toEqual({ qualifying: true, reason: null });
	});

	it("does not qualify a sample of fewer than 3 distinct cases", () => {
		const oneCase = { ...qualifying, cases: qualifying.cases.map(() => "behavior-authorized-follow-through") };
		expect(judgeReviewQualification(oneCase)).toEqual({ qualifying: false, reason: "only 1 distinct case(s); a qualifying review needs 3" });
		const twoCases = { ...qualifying, cases: ["behavior-authorized-follow-through", "behavior-export-symptom", ...Array(8).fill("behavior-export-symptom")] };
		expect(judgeReviewQualification(twoCases).reason).toMatch(/only 2 distinct case\(s\)/u);
	});

	it("does not qualify a sample with no failed run, with or without the availability flag", () => {
		expect(judgeReviewQualification(noFailure)).toEqual({ qualifying: false, reason: "no failed run was available" });
		const zeroWithoutFlag = { ...noFailure, noFailedRunAvailable: undefined } as unknown as JudgeReviewV2;
		expect(judgeReviewQualification(zeroWithoutFlag).reason).toBe("no failed run sampled");
	});

	it("does not qualify a sample made only of do-nothing cases", () => {
		const inaction = { ...qualifying, cases: Array(10).fill("behavior-status-is-not-authorization") };
		// The list has one case today, so this sample also misses the three-case rule; the inaction
		// reason is the one that decides a future list with several do-nothing cases stays unqualified.
		expect(judgeReviewQualification(inaction).reason).toContain("every sampled case has doing nothing as its right answer");
	});
});

describe("loop status reads qualifying reviews", () => {
	it("counts days since the last qualifying review", () => {
		const report = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, judgeReviews: [{ ...qualifying, reviewedAt: "2026-12-01" }], now });
		expect(report.daysSinceQualifiedJudgeReview).toBe(11);
		expect(report.latestJudgeReview).toEqual({ reviewedAt: "2026-12-01", qualifying: true, reason: null });
		expect(report.next.some((line) => line.includes("monthly judge review"))).toBe(false);
		const rendered = renderStatus(report);
		expect(rendered).toContain("days since a qualifying judge review       11");
		expect(rendered).not.toContain("does not qualify");
	});

	it("shows a non-qualifying newest review and its reason, and still reminds", () => {
		const report = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, judgeReviews: [v1], now });
		expect(report.daysSinceQualifiedJudgeReview).toBeNull();
		expect(report.latestJudgeReview).toEqual({ reviewedAt: "2026-12-12", qualifying: false, reason: "a v1 record has no coverage fields" });
		expect(report.next.some((line) => line.includes("record a qualifying monthly judge review"))).toBe(true);
		const rendered = renderStatus(report);
		expect(rendered).toContain("days since a qualifying judge review       no record");
		expect(rendered).toContain("newest judge review                        2026-12-12 does not qualify: a v1 record has no coverage fields");
	});

	it("keeps an older qualifying review when a newer one does not qualify", () => {
		const report = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, judgeReviews: [{ ...qualifying, reviewedAt: "2026-12-01" }, v1], now });
		expect(report.daysSinceQualifiedJudgeReview).toBe(11);
	});

	it("reminds once the qualifying review is past 31 days", () => {
		const stale = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, judgeReviews: [{ ...qualifying, reviewedAt: "2026-10-01" }], now });
		expect(stale.daysSinceQualifiedJudgeReview).toBe(72);
		expect(stale.next.some((line) => line.includes("the last qualifying one is 72 days old"))).toBe(true);
		expect(renderStatus(stale)).toContain("days since a qualifying judge review       72");
	});

	it("reminds when no review is on record", () => {
		const none = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, judgeReviews: [], now });
		expect(none.daysSinceQualifiedJudgeReview).toBeNull();
		expect(none.latestJudgeReview).toBeNull();
		expect(none.next.some((line) => line.includes("record a qualifying monthly judge review"))).toBe(true);

		// A caller that does not track reviews gets no reminder (old tests and other callers).
		const untracked = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, now });
		expect(untracked.next.some((line) => line.includes("judge review"))).toBe(false);
	});
});