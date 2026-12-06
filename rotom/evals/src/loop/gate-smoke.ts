/**
 * Smoke audit for a gate run: reads the judge verdicts one pair recorded and says whether they
 * can be trusted before a full run is paid for. Kept apart from `gate.ts`, which runs the cases.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** One scored run as the artifact side records it. */
export type SmokeScore = { checks?: Record<string, unknown>; missingObservation?: unknown };

/**
 * A smoke run proves the recorded output can be scored before spending a full run on it:
 * every arm produced a score, every check resolved to a boolean, and no check read a file
 * the fixture never observed. The last one is the failure this audit exists for: a judge
 * reading an unobserved path silently scored `false` and voided a whole batch.
 */
export function auditSmokeScores(scores: readonly SmokeScore[]): { ok: boolean; problems: string[] } {
	const problems: string[] = [];
	if (scores.length === 0) problems.push("no score was recorded for this case");
	for (const [index, score] of scores.entries()) {
		const checks = score.checks;
		if (!checks || typeof checks !== "object") {
			problems.push(`score ${index + 1} has no checks`);
			continue;
		}
		for (const [name, value] of Object.entries(checks)) if (typeof value !== "boolean") problems.push(`check ${name} is ${value === undefined ? "missing" : typeof value}, not a boolean`);
		const missing = score.missingObservation;
		if (Array.isArray(missing) && missing.length > 0) problems.push(`checks read unobserved path(s): ${missing.map(String).join(", ")}`);
		if (missing !== undefined && !Array.isArray(missing)) problems.push("missingObservation is not a list");
	}
	return { ok: problems.length === 0, problems };
}

/** Reads the judge verdicts the eval artifacts recorded for one case. */
export function smokeScoresFromResults(report: unknown): SmokeScore[] {
	const results = (report as { testResults?: { assertionResults?: unknown[] }[] } | undefined)?.testResults ?? [];
	const scores: SmokeScore[] = [];
	for (const file of results) {
		for (const assertion of file.assertionResults ?? []) {
			const item = assertion as { meta?: { eval?: { scores?: { metadata?: { output?: unknown } }[] } } };
			for (const score of item.meta?.eval?.scores ?? []) {
				const output = score.metadata?.output as { checks?: Record<string, unknown>; missingObservation?: unknown } | undefined;
				if (output) scores.push({ checks: output.checks, missingObservation: output.missingObservation });
			}
		}
	}
	return scores;
}

/** Per arm: scored runs, and how many of them failed each check. Check names only, no output. */
export type FailedChecks = Record<"baseline" | "candidate", { scored: number; failed: Record<string, number> }>;

/**
 * Tallies failing checks per arm from one case's `vitest-results.json`, so a failure can be traced
 * to the check that decided it (a process check failing on its own reads differently from a wrong
 * result). The arm comes from the eval's title (`…: baseline repetition 2`).
 */
export function failedChecksFromResults(report: unknown): FailedChecks | undefined {
	const results = (report as { testResults?: { assertionResults?: unknown[] }[] } | undefined)?.testResults;
	if (!Array.isArray(results)) return undefined;
	const tally: FailedChecks = { baseline: { scored: 0, failed: {} }, candidate: { scored: 0, failed: {} } };
	for (const file of results) {
		for (const assertion of file.assertionResults ?? []) {
			const item = assertion as { fullName?: unknown; ancestorTitles?: unknown; meta?: { eval?: { scores?: { metadata?: { output?: unknown } }[] } } };
			const title = [typeof item.fullName === "string" ? item.fullName : "", ...(Array.isArray(item.ancestorTitles) ? item.ancestorTitles.map(String) : [])].join(" ");
			const arm = /: (baseline|candidate) repetition \d+/u.exec(title)?.[1] as "baseline" | "candidate" | undefined;
			if (!arm) continue;
			for (const score of item.meta?.eval?.scores ?? []) {
				const checks = (score.metadata?.output as { checks?: Record<string, unknown> } | undefined)?.checks;
				if (!checks || typeof checks !== "object") continue;
				tally[arm].scored++;
				for (const [name, value] of Object.entries(checks)) if (value !== true) tally[arm].failed[name] = (tally[arm].failed[name] ?? 0) + 1;
			}
		}
	}
	return tally.baseline.scored + tally.candidate.scored > 0 ? tally : undefined;
}

/** Models a provider may report: a bounded name, or `unreported` when a reply carried none. */
export const SERVED_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;

export type ServedModels = Record<"baseline" | "candidate", string[]>;

/**
 * The models each arm's replies reported (`responseModels` in the judge output), sorted and
 * deduplicated. Absent when no run recorded them, e.g. artifacts from before they existed.
 */
export function servedModelsFromResults(report: unknown): ServedModels | undefined {
	const results = (report as { testResults?: { assertionResults?: unknown[] }[] } | undefined)?.testResults;
	if (!Array.isArray(results)) return undefined;
	const seen = { baseline: new Set<string>(), candidate: new Set<string>() };
	for (const file of results) {
		for (const assertion of file.assertionResults ?? []) {
			const item = assertion as { fullName?: unknown; ancestorTitles?: unknown; meta?: { eval?: { scores?: { metadata?: { output?: unknown } }[] } } };
			const title = [typeof item.fullName === "string" ? item.fullName : "", ...(Array.isArray(item.ancestorTitles) ? item.ancestorTitles.map(String) : [])].join(" ");
			const arm = /: (baseline|candidate) repetition \d+/u.exec(title)?.[1] as "baseline" | "candidate" | undefined;
			if (!arm) continue;
			for (const score of item.meta?.eval?.scores ?? []) {
				const models = (score.metadata?.output as { responseModels?: unknown } | undefined)?.responseModels;
				if (Array.isArray(models)) for (const model of models) if (typeof model === "string" && SERVED_MODEL.test(model)) seen[arm].add(model);
			}
		}
	}
	if (seen.baseline.size + seen.candidate.size === 0) return undefined;
	return { baseline: [...seen.baseline].sort(), candidate: [...seen.candidate].sort() };
}

/**
 * The pooling key for what served a run: the candidate arm's reported models. Both arms of one run
 * share the provider at the same time, and a frozen baseline may predate reporting, so the
 * candidate arm stands for the run.
 */
export function servedModelKey(models: ServedModels | undefined): string | undefined {
	return models && models.candidate.length > 0 ? models.candidate.join("+") : undefined;
}

/** Gate run directories in the loop dir; files there such as `gate-history.jsonl` are skipped. */
export function gateRunDirs(loopDir: string): string[] {
	if (!existsSync(loopDir)) return [];
	return readdirSync(loopDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name.startsWith("gate-")).map((entry) => join(loopDir, entry.name)).sort();
}
