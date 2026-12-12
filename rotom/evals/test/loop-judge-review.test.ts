/**
 * The monthly judge review record: what one review found, as aggregate counts only. These offline
 * tests lock the format so CI rejects a malformed or path-carrying record, and check that status
 * counts the days since the last review and reminds past 31.
 */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { latestJudgeReview, parseJudgeReview, readJudgeReviews, type JudgeReview } from "../src/loop/judge-review.ts";
import { parseGateManifest, type GateCase } from "../src/loop/gate.ts";
import { buildStatus } from "../src/loop/status.ts";

const evalsRoot = resolve(import.meta.dirname, "..");
const now = new Date("2026-12-12T00:00:00Z");

const valid: JudgeReview = { schema: "rotom-loop-judge-review/v1", machine: "mac3", reviewedAt: "2026-12-12", sampled: 10, cases: ["behavior-status-is-not-authorization"], agreed: 9, disagreed: 1, fixed: "tightened the judge's evidence check" };

const tuned: GateCase = { suite: "cases/x.eval.ts", caseId: "tuned-case", role: "reproduced", enableEnv: "ROTOM_EVAL_X", caseEnv: "ROTOM_EVAL_X_CASE", repeatsEnv: "ROTOM_EVAL_X_REPEATS", ledger: "L-2026-11-24-example", repeats: 3 };
const manifest = parseGateManifest(JSON.stringify({ schema: "rotom-loop-gate/v1", model: { provider: "qoder", model: "dfmodel" }, repeats: 3, cases: [tuned] }));

describe("judge review record", () => {
	it("accepts every record committed to this repository", () => {
		// A malformed or path-carrying file must fail here, in CI, not when status reads it.
		const reviews = readJudgeReviews(evalsRoot);
		expect(reviews.length).toBeGreaterThan(0);
		expect(latestJudgeReview(reviews)).toBeDefined();
	});

	it("parses a valid record", () => {
		expect(parseJudgeReview(JSON.stringify(valid), "x")).toEqual(valid);
	});

	it("rejects a wrong schema, counts and cases", () => {
		expect(() => parseJudgeReview(JSON.stringify({ ...valid, schema: "v2" }), "x")).toThrow(/schema/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...valid, agreed: 11 }), "x")).toThrow(/agreed \+ disagreed/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...valid, sampled: 0 }), "x")).toThrow(/sampled/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...valid, cases: [] }), "x")).toThrow(/cases/u);
		expect(() => parseJudgeReview("not json", "x")).toThrow(/invalid JSON/u);
	});

	it("rejects a local path anywhere in the record", () => {
		expect(() => parseJudgeReview(JSON.stringify({ ...valid, fixed: "see /Users/me/notes.md" }), "x")).toThrow(/local path/u);
		expect(() => parseJudgeReview(JSON.stringify({ ...valid, cases: ["~/case"] }), "x")).toThrow(/case id/u);
	});

	it("counts days since the last review and reminds past 31 days", () => {
		const recent = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, lastJudgeReview: "2026-12-01", now });
		expect(recent.daysSinceJudgeReview).toBe(11);
		expect(recent.next.some((line) => line.includes("monthly judge review"))).toBe(false);

		const stale = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, lastJudgeReview: "2026-10-01", now });
		expect(stale.daysSinceJudgeReview).toBe(72);
		expect(stale.next.some((line) => line.includes("monthly judge review"))).toBe(true);

		const none = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, lastJudgeReview: null, now });
		expect(none.daysSinceJudgeReview).toBeNull();
		expect(none.next.some((line) => line.includes("record a monthly judge review"))).toBe(true);

		// A caller that does not track reviews gets no reminder (old tests and other callers).
		const untracked = buildStatus({ manifest, history: [], ledger: [], weekly: undefined, now });
		expect(untracked.next.some((line) => line.includes("judge review"))).toBe(false);
	});
});