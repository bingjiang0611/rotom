/**
 * The monthly judge review record. `loop-ops.md` asks for ten gate runs to be re-read by a person
 * each month to check that the judge agrees with them; this module holds the aggregate record of
 * one such review. A record carries counts only — how many runs were sampled, from which cases,
 * how many agreed, how many did not, and what was fixed. It never carries session text or a local
 * path, so it can be committed and read from any machine.
 *
 * A record also has to show that the sample could have found a problem. A review of one case, or
 * of only passing runs, cannot tell a false pass from a false failure, so v2 records carry the
 * judge's own pass/fail split and `judgeReviewQualification` decides whether the review counts.
 * v1 records still parse, and always read as not qualifying.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { INACTION_IS_CORRECT } from "../continuation-inaction.ts";

export const JUDGE_REVIEW_SCHEMA = "rotom-loop-judge-review/v2";
export const JUDGE_REVIEW_SCHEMA_V1 = "rotom-loop-judge-review/v1";

/** A case counts as covered only when at least this many distinct cases were sampled. */
export const MIN_REVIEW_CASES = 3;

type JudgeReviewBase = {
	/** Lowercase machine label; must match the directory it is read from. */
	machine: string;
	/** `YYYY-MM-DD`; must match the file name. */
	reviewedAt: string;
	/** Gate runs read by hand in this review. */
	sampled: number;
	/** Case ids the sample came from; coverage counts distinct ids. */
	cases: string[];
	/** Sampled runs where the judge's verdict matched the reviewer's reading. */
	agreed: number;
	/** Sampled runs where it did not. */
	disagreed: number;
	/** What was changed in response; `none` when there was nothing to fix. */
	fixed: string;
};

/** A record written before coverage fields existed. Valid, but cannot show what it covered. */
export type JudgeReviewV1 = JudgeReviewBase & { schema: typeof JUDGE_REVIEW_SCHEMA_V1 };

export type JudgeReviewV2 = JudgeReviewBase & {
	schema: typeof JUDGE_REVIEW_SCHEMA;
	/** Sampled runs the judge passed. */
	passedRuns: number;
	/** Sampled runs the judge failed. */
	failedRuns: number;
	/** Set when no failing run exists anywhere in this machine's gate artifacts. */
	noFailedRunAvailable?: true;
};

export type JudgeReview = JudgeReviewV1 | JudgeReviewV2;

export type JudgeReviewQualification = {
	qualifying: boolean;
	/** Why the review does not count; `null` when it qualifies. */
	reason: string | null;
};

const LABEL = /^[a-z0-9][a-z0-9._-]*$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
// A local path has no place in a committed aggregate. Match POSIX home/root roots, a Windows
// drive path, a file URL, or the private loop directory.
const LOCAL_PATH = /(?:^|[\s"'=(])(?:~\/|\/(?:Users|home|root|private|var|tmp)\/|[A-Za-z]:\\\\|file:\/\/)|\.rotom[\\/]/u;

function assertNoLocalPaths(value: unknown, where: string): void {
	const walk = (node: unknown): void => {
		if (typeof node === "string") {
			if (LOCAL_PATH.test(node)) throw new Error(`${where}: contains a local path; a review records aggregates only`);
		} else if (Array.isArray(node)) {
			for (const item of node) walk(item);
		} else if (node && typeof node === "object") {
			for (const item of Object.values(node)) walk(item);
		}
	};
	walk(value);
}

const integer = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

/** Parse and validate one review file. Throws on any malformed field or a local path. */
export function parseJudgeReview(text: string, where: string): JudgeReview {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error(`${where}: invalid JSON`);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${where}: must be an object`);
	const value = raw as Record<string, unknown>;
	const v1 = value.schema === JUDGE_REVIEW_SCHEMA_V1;
	if (!v1 && value.schema !== JUDGE_REVIEW_SCHEMA) throw new Error(`${where}: schema must be ${JUDGE_REVIEW_SCHEMA} or ${JUDGE_REVIEW_SCHEMA_V1}`);
	if (typeof value.machine !== "string" || !LABEL.test(value.machine)) throw new Error(`${where}: machine must be a lowercase label`);
	if (typeof value.reviewedAt !== "string" || !DATE.test(value.reviewedAt) || Number.isNaN(Date.parse(value.reviewedAt))) throw new Error(`${where}: reviewedAt must be YYYY-MM-DD`);
	if (!integer(value.sampled) || value.sampled < 1) throw new Error(`${where}: sampled must be a positive integer`);
	if (!Array.isArray(value.cases) || value.cases.length < 1) throw new Error(`${where}: cases must be a non-empty array`);
	const cases = value.cases.map((entry) => {
		if (typeof entry !== "string" || !LABEL.test(entry)) throw new Error(`${where}: each case must be a case id`);
		return entry;
	});
	if (!integer(value.agreed) || value.agreed < 0) throw new Error(`${where}: agreed must be a non-negative integer`);
	if (!integer(value.disagreed) || value.disagreed < 0) throw new Error(`${where}: disagreed must be a non-negative integer`);
	if (value.agreed + value.disagreed !== value.sampled) throw new Error(`${where}: agreed + disagreed must equal sampled`);
	if (typeof value.fixed !== "string" || !value.fixed.trim()) throw new Error(`${where}: fixed must be a non-empty string`);
	const base: JudgeReviewBase = { machine: value.machine, reviewedAt: value.reviewedAt, sampled: value.sampled, cases, agreed: value.agreed, disagreed: value.disagreed, fixed: value.fixed };
	if (v1) {
		assertNoLocalPaths(raw, where);
		return { schema: JUDGE_REVIEW_SCHEMA_V1, ...base };
	}
	if (!integer(value.passedRuns) || value.passedRuns < 0) throw new Error(`${where}: passedRuns must be a non-negative integer`);
	if (!integer(value.failedRuns) || value.failedRuns < 0) throw new Error(`${where}: failedRuns must be a non-negative integer`);
	if (value.passedRuns + value.failedRuns !== value.sampled) throw new Error(`${where}: passedRuns + failedRuns must equal sampled`);
	if (value.failedRuns === 0 && value.noFailedRunAvailable !== true) throw new Error(`${where}: failedRuns 0 needs noFailedRunAvailable: true`);
	if (value.failedRuns > 0 && value.noFailedRunAvailable !== undefined) throw new Error(`${where}: noFailedRunAvailable is only for a sample with no failed run`);
	assertNoLocalPaths(raw, where);
	return {
		schema: JUDGE_REVIEW_SCHEMA,
		...base,
		passedRuns: value.passedRuns,
		failedRuns: value.failedRuns,
		...(value.noFailedRunAvailable === true ? { noFailedRunAvailable: true as const } : {}),
	};
}

/**
 * Whether this review could have found a judge problem. A qualifying review samples at least
 * three distinct cases, includes at least one run the judge failed, and includes at least one
 * case whose right answer is to act — a sample of only "do nothing" cases can see a false pass
 * on inaction but never a false failure of real work.
 */
export function judgeReviewQualification(review: JudgeReview): JudgeReviewQualification {
	if (review.schema === JUDGE_REVIEW_SCHEMA_V1) return { qualifying: false, reason: "a v1 record has no coverage fields" };
	const distinct = [...new Set(review.cases)];
	const missing: string[] = [];
	if (distinct.length < MIN_REVIEW_CASES) missing.push(`only ${distinct.length} distinct case(s); a qualifying review needs ${MIN_REVIEW_CASES}`);
	if (review.failedRuns < 1) missing.push(review.noFailedRunAvailable ? "no failed run was available" : "no failed run sampled");
	if (distinct.every((id) => id in INACTION_IS_CORRECT)) missing.push("every sampled case has doing nothing as its right answer");
	return missing.length === 0 ? { qualifying: true, reason: null } : { qualifying: false, reason: missing.join("; ") };
}

/** Every committed review, validated; sorted oldest first. Throws on the first malformed file. */
export function readJudgeReviews(evalsRoot: string): JudgeReview[] {
	const root = join(evalsRoot, "loop", "results", "judge-review");
	if (!existsSync(root)) return [];
	const reviews: { review: JudgeReview; name: string }[] = [];
	for (const machine of readdirSync(root, { withFileTypes: true })) {
		if (!machine.isDirectory()) continue;
		const dir = join(root, machine.name);
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const where = `loop/results/judge-review/${machine.name}/${name}`;
			const review = parseJudgeReview(readFileSync(join(dir, name), "utf8"), where);
			if (review.machine !== machine.name) throw new Error(`${where}: machine ${review.machine} does not match the directory`);
			// `<reviewedAt>.json`, or `<reviewedAt>-<label>.json` when a day already has a record
			// (a second review may supersede one the same machine filed that morning).
			const plain = `${review.reviewedAt}.json`;
			const suffixed = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9._-]*\.json$/u.test(name);
			if (name !== plain && !(suffixed && name.startsWith(`${review.reviewedAt}-`))) {
				throw new Error(`${where}: file name must be <reviewedAt>.json or <reviewedAt>-<label>.json`);
			}
			reviews.push({ review, name });
		}
	}
	// Same-day records: the plain `<date>.json` first, then suffixed ones in name order, so a
	// suffixed review supersedes one the same machine filed that morning.
	const order = ({ review, name }: { review: JudgeReview; name: string }) => `${review.reviewedAt}/${name === `${review.reviewedAt}.json` ? "0" : `1-${name}`}`;
	return reviews.sort((left, right) => order(left).localeCompare(order(right))).map(({ review }) => review);
}

export function latestJudgeReview(reviews: readonly JudgeReview[]): JudgeReview | undefined {
	return [...reviews].sort((left, right) => left.reviewedAt.localeCompare(right.reviewedAt)).at(-1);
}

/** The newest review that counts; older qualifying reviews still hold when a later one does not. */
export function latestQualifyingJudgeReview(reviews: readonly JudgeReview[]): JudgeReview | undefined {
	return [...reviews].filter((review) => judgeReviewQualification(review).qualifying).sort((left, right) => left.reviewedAt.localeCompare(right.reviewedAt)).at(-1);
}