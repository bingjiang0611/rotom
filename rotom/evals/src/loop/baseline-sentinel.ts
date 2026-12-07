/**
 * Baseline sentinel: the frozen baseline product runs as the baseline arm of every gate, and its
 * code never changes, so a move in its keep-case pass rate over time cannot be rotom — it is the
 * model or the service moving, or noise. qoder reports only the router name `auto` for dfmodel
 * (2026-12-06), so this is the one signal we have that a backend swap happened. It reads the gate
 * history's baseline arm only; the candidate arm is never a sentinel because its code changes.
 */
import { isoWeek } from "./harvest-report.ts";
import type { GateHistoryRecord } from "./gate-history.ts";

export type Band = { low: number; high: number };

/**
 * 95% Wilson score interval for a binomial proportion, as a rate in [0, 1]. Unlike the normal
 * interval it stays inside [0, 1] and behaves at 0 and n passes, which a pass rate reaches often.
 */
export function wilsonInterval(passes: number, trials: number, z = 1.96): Band | null {
	if (trials <= 0) return null;
	const phat = passes / trials;
	const denom = 1 + (z * z) / trials;
	const center = phat + (z * z) / (2 * trials);
	const spread = z * Math.sqrt((phat * (1 - phat)) / trials + (z * z) / (4 * trials * trials));
	const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
	return { low: round((center - spread) / denom), high: round((center + spread) / denom) };
}

export type SentinelWeek = {
	week: string;
	runs: number;
	pairs: number;
	pass: number;
	rate: number | null;
	band: Band | null;
	/**
	 * The week's own Wilson band does not overlap the group's pooled Wilson band (all weeks). A
	 * week below `minPairs` is never flagged, and comparing against the pool, which includes this
	 * week, is deliberately conservative: a lone anomaly is flagged, a bimodal split is not.
	 * `null` when there is only this week, or it is too thin.
	 */
	outOfBand: boolean | null;
};

export type SentinelGroup = {
	caseId: string;
	caseVersion: string;
	baselineProduct: string;
	/** The models the baseline arm reported across these runs; `auto` for dfmodel today. */
	servedModels: string[];
	runs: number;
	pairs: number;
	pass: number;
	rate: number | null;
	band: Band | null;
	weeks: SentinelWeek[];
	/** Any week with `outOfBand === true`: the group's baseline pass rate shifted over time. */
	shifted: boolean;
};

/** Bands overlap when neither lies entirely above the other. */
function overlap(a: Band, b: Band): boolean {
	return a.low <= b.high && b.low <= a.high;
}

/**
 * Pools the baseline arm by frozen product, case and case version — never mixing a case's
 * revisions or two different frozen baselines — then splits each group by ISO week and flags
 * weeks whose baseline pass rate moved. `minPairs` guards against flagging a thin week.
 */
export function baselineSentinel(records: readonly GateHistoryRecord[], options: { since?: Date; caseId?: string; minPairs?: number } = {}): SentinelGroup[] {
	const minPairs = options.minPairs ?? 5;
	const groups = new Map<string, { caseId: string; caseVersion: string; baselineProduct: string; served: Set<string>; weeks: Map<string, { runs: number; pairs: number; pass: number }> }>();
	for (const record of records) {
		if (options.since && new Date(record.recordedAt).getTime() < options.since.getTime()) continue;
		if (options.caseId && record.caseId !== options.caseId) continue;
		if (record.role !== "control") continue;
		const caseVersion = record.caseVersion ?? "unversioned";
		const key = [record.baselineProduct, record.caseId, caseVersion].join("\u0000");
		const group = groups.get(key) ?? { caseId: record.caseId, caseVersion, baselineProduct: record.baselineProduct, served: new Set<string>(), weeks: new Map() };
		group.served.add(record.servedModel ?? "unrecorded");
		const week = isoWeek(record.recordedAt);
		const bucket = group.weeks.get(week) ?? { runs: 0, pairs: 0, pass: 0 };
		bucket.runs++;
		bucket.pairs += record.pairs;
		bucket.pass += record.baselinePass;
		group.weeks.set(week, bucket);
		groups.set(key, group);
	}
	return [...groups.values()].map((group) => {
		const weekEntries = [...group.weeks.entries()].sort(([a], [b]) => a.localeCompare(b));
		const totalPairs = weekEntries.reduce((sum, [, week]) => sum + week.pairs, 0);
		const totalPass = weekEntries.reduce((sum, [, week]) => sum + week.pass, 0);
		const totalRuns = weekEntries.reduce((sum, [, week]) => sum + week.runs, 0);
		const pooledBand = wilsonInterval(totalPass, totalPairs);
		const weeks: SentinelWeek[] = weekEntries.map(([week, bucket]) => {
			const band = wilsonInterval(bucket.pass, bucket.pairs);
			const rate = bucket.pairs > 0 ? Math.round((bucket.pass / bucket.pairs) * 1000) / 1000 : null;
			const outOfBand = pooledBand === null || band === null || weekEntries.length < 2 || bucket.pairs < minPairs ? null : !overlap(band, pooledBand);
			return { week, runs: bucket.runs, pairs: bucket.pairs, pass: bucket.pass, rate, band, outOfBand };
		});
		return {
			caseId: group.caseId,
			caseVersion: group.caseVersion,
			baselineProduct: group.baselineProduct,
			servedModels: [...group.served].sort(),
			runs: totalRuns,
			pairs: totalPairs,
			pass: totalPass,
			rate: totalPairs > 0 ? Math.round((totalPass / totalPairs) * 1000) / 1000 : null,
			band: wilsonInterval(totalPass, totalPairs),
			weeks,
			shifted: weeks.some((week) => week.outOfBand === true),
		};
	}).sort((a, b) => a.caseId.localeCompare(b.caseId) || a.caseVersion.localeCompare(b.caseVersion));
}
