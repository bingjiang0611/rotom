/**
 * The monthly judge review record. `loop-ops.md` asks for ten gate runs to be re-read by a person
 * each month to check that the judge agrees with them; this module holds the aggregate record of
 * one such review. A record carries counts only — how many runs were sampled, from which cases,
 * how many agreed, how many did not, and what was fixed. It never carries session text or a local
 * path, so it can be committed and read from any machine.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const JUDGE_REVIEW_SCHEMA = "rotom-loop-judge-review/v1";

export type JudgeReview = {
	schema: typeof JUDGE_REVIEW_SCHEMA;
	/** Lowercase machine label; must match the directory it is read from. */
	machine: string;
	/** `YYYY-MM-DD`; must match the file name. */
	reviewedAt: string;
	/** Gate runs read by hand in this review. */
	sampled: number;
	/** Case ids the sample came from. */
	cases: string[];
	/** Sampled runs where the judge's verdict matched the reviewer's reading. */
	agreed: number;
	/** Sampled runs where it did not. */
	disagreed: number;
	/** What was changed in response; `none` when there was nothing to fix. */
	fixed: string;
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
	if (value.schema !== JUDGE_REVIEW_SCHEMA) throw new Error(`${where}: schema must be ${JUDGE_REVIEW_SCHEMA}`);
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
	assertNoLocalPaths(raw, where);
	return { schema: JUDGE_REVIEW_SCHEMA, machine: value.machine, reviewedAt: value.reviewedAt, sampled: value.sampled, cases, agreed: value.agreed, disagreed: value.disagreed, fixed: value.fixed };
}

/** Every committed review, validated; sorted oldest first. Throws on the first malformed file. */
export function readJudgeReviews(evalsRoot: string): JudgeReview[] {
	const root = join(evalsRoot, "loop", "results", "judge-review");
	if (!existsSync(root)) return [];
	const reviews: JudgeReview[] = [];
	for (const machine of readdirSync(root, { withFileTypes: true })) {
		if (!machine.isDirectory()) continue;
		const dir = join(root, machine.name);
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const where = `loop/results/judge-review/${machine.name}/${name}`;
			const review = parseJudgeReview(readFileSync(join(dir, name), "utf8"), where);
			if (review.machine !== machine.name) throw new Error(`${where}: machine ${review.machine} does not match the directory`);
			if (`${review.reviewedAt}.json` !== name) throw new Error(`${where}: file name must be <reviewedAt>.json`);
			reviews.push(review);
		}
	}
	return reviews.sort((left, right) => left.reviewedAt.localeCompare(right.reviewedAt));
}

export function latestJudgeReview(reviews: readonly JudgeReview[]): JudgeReview | undefined {
	return [...reviews].sort((left, right) => left.reviewedAt.localeCompare(right.reviewedAt)).at(-1);
}