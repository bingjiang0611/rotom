/** Read redacted per-task observations from one campaign. No model calls, no transcripts. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CM_CASE_IDS } from "./cm-cases.ts";
import { summarizeCmMetrics } from "./cm-metrics.ts";
import type { runReplay } from "./cm-replay.ts";
import { CM_ROUTES } from "./cm-transport.ts";

export type MatrixRow = Awaited<ReturnType<typeof runReplay>> & {
	runner?: string;
	cycleAttempt?: number;
	startedUtc?: number;
	load?: number[];
};
export const ARMS = ["A", "B", "C", "baseline", "final"] as const;
export type Arm = typeof ARMS[number];
type Slot = Map<Arm, MatrixRow>;
type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Card = {
	date: string; commits: string[]; provider: string; model: string; currency: string;
	rates: Rates; tiers: Array<Rates & { inputTokensAbove: number }>;
};

/** Optional pinned catalog prices for the text-only matrix. Never infer a subscription charge. */
export function priceKnown(rows: MatrixRow[], card: Card): MatrixRow[] {
	if (card.currency !== "USD" || !/^\d{4}-\d{2}-\d{2}$/u.test(card.date) ||
		[card.rates, ...card.tiers].some(r => [r.input, r.output, r.cacheRead, r.cacheWrite].some(n => !Number.isFinite(n) || n <= 0)) ||
		card.tiers.some(t => !Number.isSafeInteger(t.inputTokensAbove) || t.inputTokensAbove < 0))
		throw new Error("Missing or invalid price");
	const tiers = [...card.tiers].sort((a, b) => b.inputTokensAbove - a.inputTokensAbove);
	return rows.map(r => {
		if (r.route.provider !== card.provider || r.route.id !== card.model || (r.code && !card.commits.includes(r.code)))
			throw new Error("Unverified price scope");
		if (!r.code) return r;
		const attempts = r.run.attempts.map(a => {
			if (a.cost || a.input === null || a.cacheRead === null || a.cacheWrite === null || a.output === null) return a;
			const gross = a.input + a.cacheRead + a.cacheWrite;
			if (gross !== a.totalInput) return a;
			const rates = tiers.find(t => gross > t.inputTokensAbove) ?? card.rates;
			const amount = (rates.input * a.input + rates.cacheRead * a.cacheRead +
				rates.cacheWrite * a.cacheWrite + rates.output * a.output) / 1_000_000;
			return amount > 0 && Number.isFinite(amount)
				? { ...a, cost: { amount, unit: "USD" as const, basis: "estimated" as const } } : a;
		});
		return { ...r, run: { ...r.run, attempts } };
	});
}
const scored = (r: MatrixRow) => r.run.status === "pass" || r.run.status === "fail";
const key = (r: MatrixRow) => r.id + "/" + r.repetition;
const unique = <T>(items: T[]) => Array.from(new Set(items));

/** With complete gross input, every unsplit token may be either a miss or a hit. */
export function cacheBounds(a: ReturnType<typeof summarizeCmMetrics>["all"]) {
	if (!a.totalInput || a.covered === a.attempts) return null;
	const read = a.known.cacheRead ?? 0;
	const missing = a.totalInput - (a.known.denominator ?? 0);
	return { min: read / a.totalInput, max: (read + missing) / a.totalInput, missing };
}

export function timing(values: (number | null | undefined)[]) {
	const v = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
	const count = v.length;
	return {
		count, min: v[0] ?? null, max: v.at(-1) ?? null,
		median: count ? (v[Math.floor((count - 1) / 2)] + v[Math.floor(count / 2)]) / 2 : null,
		p95: count >= 20 ? v[Math.ceil(count * 0.95) - 1] : null,
	};
}

function countBy(keys: string[]) {
	const counts: Record<string, number> = Object.create(null);
	for (const k of keys) counts[k] = (counts[k] ?? 0) + 1;
	return counts;
}

export function aggregate(rows: MatrixRow[]) {
	const metrics = summarizeCmMetrics(rows.map(r => r.run));
	const sum = (select: (r: MatrixRow) => number | null | undefined) => {
		const v = rows.map(select).filter((x): x is number => x != null && Number.isFinite(x));
		return v.length ? v.reduce((a, b) => a + b, 0) : null;
	};
	const checks = rows.flatMap(r => r.compactions);
	const applied = checks.filter(c => ["background", "foreground", "extension"].includes(c.outcome));
	const candidates = rows.flatMap(r => r.candidates);
	const dispositions: Record<string, { count: number; requests: number; reports: number; tokens: number | null }> = Object.create(null);
	for (const c of candidates) {
		const d = dispositions[c.reason] ??= { count: 0, requests: 0, reports: 0, tokens: null };
		d.count++;
		d.requests += c.requests;
		d.reports += c.reports;
		if (c.reports) d.tokens = (d.tokens ?? 0) + c.reportedTokens;
	}
	const followup = rows.flatMap(r => {
		const main = r.run.attempts.filter(a => a.kind === "main");
		// A stale usage anchor may cause another check before the next dispatch.
		// All checks contribute to waiting, but there is only one outgoing prefix.
		const transitions = new Map(r.compactions.map(c => [c.mainBefore, c]));
		return Array.from(transitions.values(), c => {
			const next = r.stats?.prefixes[c.mainBefore];
			const first = main[c.mainBefore];
			const five = main.slice(c.mainBefore, c.mainBefore + 5);
			const t = summarizeCmMetrics([{ ...r.run, attempts: five }]).all;
			return {
				check: c.outcome, changed: next?.changed ?? null, header: next?.header ?? null,
				previous: main[c.mainBefore - 1]?.totalInput ?? null,
				first: first?.totalInput ?? null,
				window: { attempts: t.attempts, totalInput: t.totalInput, input: t.input, cacheRead: t.cacheRead },
			};
		});
	});
	const background = rows.flatMap(r => r.run.attempts.filter(a => a.kind === "background"));
	const recovery = {
		checks: checks.length, cuts: applied.length, outcomes: countBy(checks.map(c => c.outcome)),
		deferred: checks.filter(c => c.outcome === "deferred").length,
		offloads: sum(r => r.observed?.offloads), released: sum(r => r.observed?.estimatedReleased),
		candidates: candidates.length, adopted: applied.filter(c => c.outcome === "background").length,
		discarded: candidates.filter(c => c.reason !== "applied").length, backgroundRequests: background.length,
		knownBackgroundTokens: background.reduce<number | null>((n, a) =>
			a.totalInput === null || a.output === null ? n : (n ?? 0) + a.totalInput + a.output, null),
		backgroundCoverage: background.filter(a => a.totalInput !== null && a.output !== null).length,
		waitMs: timing(checks.map(c => c.ms)), cutMs: timing(applied.map(c => c.ms)),
		waitPerTaskMs: timing(rows.filter(scored).map(r => r.compactions.reduce((s, c) => s + c.ms, 0))),
		takeMs: timing(candidates.map(c => c.waitMs)), generationMs: timing(candidates.map(c => c.generationMs)),
		firstActionMs: timing(rows.flatMap(r => r.firstActions)),
		recalls: sum(r => r.observed?.recalled), recallChars: sum(r => r.observed?.recallChars),
		query: sum(r => r.observed?.queries), ref: sum(r => r.observed?.refReads), errors: sum(r => r.observed?.recallErrors),
		images: sum(r => r.observed?.recallImages), refs: sum(r => r.observed?.originalRefs),
		overThree: rows.filter(r => r.observed && r.observed.recalled > 3).length,
		repeatAttempts: sum(r => r.duplicateWrites), duplicateEffects: sum(r => r.activity?.duplicateEffects),
		writes: sum(r => r.activity?.writes), effects: sum(r => r.activity?.effects), wrongBatches: sum(r => r.activity?.wrongBatch),
		reads: sum(r => r.activity?.reads), missedReads: sum(r => r.activity?.missedReads), incompleteReads: sum(r => r.activity?.incompleteReads),
		failedReads: sum(r => r.activity?.failedReads), requiredReads: sum(r => r.activity?.requiredReads),
		invalidActions: countBy(rows.flatMap(r => Object.entries(r.checks ?? {}).filter(([, v]) => !v).map(([k]) => k))),
		scoredActions: rows.filter(r => !!r.checks).length,
		correctArtifacts: rows.filter(r => r.checks?.finalArtifacts === true).length,
		actionViolations: rows.filter(r => Object.entries(r.checks ?? {}).some(([k, ok]) => k !== "finalArtifacts" && !ok)).length,
		packFull: sum(r => r.pack?.full), packShort: sum(r => r.pack?.short), packFirst: sum(r => r.pack?.first),
		earliest: timing(rows.map(r => r.pack?.earliest)), postChecks: followup.length,
	};
	const credits = {
		reported: sum(r => r.credits?.reported), unknown: sum(r => r.credits?.unknown),
		nonBillable: sum(r => r.credits?.nonBillable), known: sum(r => r.credits?.credits),
		missing: sum(r => r.route.provider === "qoder" ? Math.max(0, r.run.attempts.length -
			(r.credits?.reported ?? 0) - (r.credits?.unknown ?? 0)) : null),
	};
	// The session collector covers all requests together. It does not price the main stream separately.
	if (!metrics.all.priced && credits.known !== null && rows.every(r =>
		r.route.provider === "qoder" && r.credits?.unknown === 0 && r.credits.reported === r.run.attempts.length &&
		r.credits.credits !== null && Number.isFinite(r.credits.credits) && r.credits.credits >= 0)) {
		metrics.all.cost = { unit: "Cr", amount: credits.known, basis: "reported" };
		metrics.all.priced = metrics.all.attempts;
		metrics.all.costPerSuccess = metrics.passed ? credits.known / metrics.passed : null;
		metrics.all.nonBillable = credits.nonBillable ?? 0;
		metrics.all.subtotals = { Cr: credits.known };
	}
	const slowest = rows.filter(scored).sort((a, b) => (b.run.wallMs ?? 0) - (a.run.wallMs ?? 0))[0];
	return {
		metrics, recovery, credits, dispositions, followup,
		cleanupMs: timing(rows.map(r => r.cleanupMs)),
		denials: Object.fromEntries(unique(rows.flatMap(r => Object.keys(r.activity?.denials ?? {})))
			.map(k => [k, sum(r => r.activity?.denials?.[k])])),
		verified: sum(r => r.stats?.verified), rawReceipts: sum(r => r.stats?.rawReceipts),
		transport: countBy(rows.flatMap(r => r.stats?.statuses.map(String) ?? [])),
		infra: countBy(rows.filter(r => !scored(r)).map(r => r.failure ?? r.run.status)),
		restartedTasks: rows.filter(r => (r.cycleAttempt ?? 1) > 1).length,
		load: timing(rows.map(r => r.load?.[0])),
		slowest: slowest && {
			scenario: slowest.id, repetition: slowest.repetition, status: slowest.run.status, ms: slowest.run.wallMs,
			main: slowest.stats?.main, checks: slowest.compactions.length, calls: slowest.run.attempts.length,
			compactionMs: slowest.compactions.reduce((acc, c) => acc + c.ms, 0), recalls: slowest.observed?.recalled,
		},
	};
}

function byArm(rows: MatrixRow[]) {
	return Object.fromEntries(ARMS.map(arm => [arm, aggregate(rows.filter(r => r.arm === arm))])) as Record<Arm, ReturnType<typeof aggregate>>;
}

function pairs(slots: Slot[], left: Arm, right: Arm) {
	const usable = slots.filter(s => s.has(left) && s.has(right));
	const both = usable.filter(s => s.get(left)!.run.status === "pass" && s.get(right)!.run.status === "pass");
	return {
		count: usable.length, bothPassed: both.length,
		wins: usable.filter(s => s.get(left)!.run.status === "fail" && s.get(right)!.run.status === "pass").length,
		losses: usable.filter(s => s.get(left)!.run.status === "pass" && s.get(right)!.run.status === "fail").length,
		wallDeltaMs: timing(usable.map(s => s.get(right)!.run.wallMs! - s.get(left)!.run.wallMs!)),
		sameSuccessMs: timing(both.map(s => s.get(right)!.run.wallMs! - s.get(left)!.run.wallMs!)),
		faster: both.filter(s => s.get(right)!.run.wallMs! < s.get(left)!.run.wallMs!).length,
	};
}

/** Runs which never completed remain in the all-attempt ledger. Only common scored slots enter the contrasts. */
export function compareRoute(input: MatrixRow[], repeats = 5, expectedCases: number = CM_CASE_IDS.length) {
	const ids = new Map<string, MatrixRow>();
	const builds = new Map<string, string>();
	const slots = new Map<string, Slot>();
	const route = input[0]?.route;
	for (const r of input) {
		const prior = ids.get(r.run.runId);
		if (prior && !isDeepStrictEqual(prior, r)) throw new Error("Conflicting duplicate run");
		if (prior) continue;
		ids.set(r.run.runId, r);
		const arm = ARMS.find(a => r.arm === a);
		if (r.schema !== 1 || !arm || !route || !CM_ROUTES.some(m => isDeepStrictEqual(m, r.route)) ||
			!isDeepStrictEqual(route, r.route) || !CM_CASE_IDS.includes(r.id) ||
			!Number.isSafeInteger(r.repetition) || r.repetition < 1 || r.repetition > repeats)
			throw new Error("Unrecognized or mixed campaign");
		if (!scored(r)) continue;
		const stats = r.stats;
		if (!stats || stats.mismatch || stats.accountingFailed || stats.verified !== stats.attempts ||
			stats.attempts !== r.run.attempts.length || !stats.verified || r.routed.length !== 1 ||
			r.routed[0] !== route.id || r.thresholds.length !== 1 || !r.fork || !r.lock || !r.code || !r.fixtureDigest ||
			!Number.isSafeInteger(stats.window) || stats.window <= 0 ||
			(typeof r.run.wallMs !== "number" || !Number.isFinite(r.run.wallMs) || r.run.wallMs < 0))
			throw new Error("Unverified scored task");
		const build = arm === "baseline" || arm === "final" ? arm : "strategies";
		const identity = [r.code ?? "", r.fork, r.lock, r.resourceDigest ?? "", stats.window].join("/");
		const previous = builds.get(build);
		if (previous && previous !== identity) throw new Error("Mixed builds or windows");
		builds.set(build, identity);
		const slot = slots.get(key(r)) ?? new Map<Arm, MatrixRow>();
		if (slot.has(arm)) throw new Error("Duplicate scored slot");
		const other = slot.values().next().value;
		if (other && (other.fixtureDigest !== r.fixtureDigest || other.thresholds[0] !== r.thresholds[0] ||
			other.stats?.window !== stats.window)) throw new Error("Non-equivalent paired fixtures");
		slot.set(arm, r);
		slots.set(key(r), slot);
	}
	const rows = [...ids.values()];
	if (unique(rows.map(r => r.runner)).length > 1) throw new Error("Mixed runners");
	const cases = [...slots.values()];
	const experiments = cases.filter(s => s.has("A") && s.has("B") && s.has("C"));
	const versions = cases.filter(s => s.has("baseline") && s.has("final"));
	const balanced = [
		...experiments.flatMap(s => (["A", "B", "C"] as const).map(a => s.get(a)!)),
		...versions.flatMap(s => (["baseline", "final"] as const).map(a => s.get(a)!)),
	];
	const started = rows.flatMap(r => r.startedUtc === undefined ? [] : [r.startedUtc]);
	const all = byArm(rows);
	const valid = rows.filter(scored);
	const validated = valid.length === rows.length ? all : byArm(valid);
	return {
		route, window: valid[0]?.stats?.window, attempts: rows.length, repeats, builds: Object.fromEntries(builds),
		span: started.length ? [Math.min(...started), Math.max(...started)] : [],
		fullPairs: balanced.length === expectedCases * repeats * ARMS.length,
		all, validated, paired: valid.length === balanced.length ? validated : byArm(balanced),
		versions: pairs(versions, "baseline", "final"), first: pairs(experiments, "A", "B"), batch: pairs(experiments, "A", "C"),
	};
}

export function analyze(rows: MatrixRow[]) {
	return {
		total: compareRoute(rows),
		scenarios: Object.fromEntries(CM_CASE_IDS.map(id => [id, compareRoute(rows.filter(r => r.id === id), 5, 1)])),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const [, , dir, model, pricing] = process.argv;
	if (!dir || !CM_ROUTES.some(m => m.id === model)) throw new Error("Select one matrix directory and model");
	const rows = readdirSync(dir).filter(file => file.startsWith(model + "_") && file.endsWith(".json"))
		.map(file => JSON.parse(readFileSync(join(dir, file), "utf8")) as MatrixRow);
	if (rows.some(r => r.route.id !== model)) throw new Error("Unexpected input route");
	console.log(JSON.stringify(analyze(pricing ? priceKnown(rows, JSON.parse(readFileSync(pricing, "utf8"))) : rows)));
}
