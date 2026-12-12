/**
 * Regression gate: re-runs only cases whose failure was reproduced on a frozen
 * baseline (plus their controls) and turns `comparisons.json` into a verdict.
 *
 * The verdict depends on the candidate arm only. The baseline arm is reported
 * for drift: against the pre-fix product it shows the case still discriminates,
 * against the last release it is expected to pass as well.
 *
 * The vitest exit code is never the verdict: the baseline arm has no threshold
 * and a failing candidate exits non-zero by design. Missing or partial
 * observations are `unknown`, never `held`.
 */
import { caseVersion } from "./case-version.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { describeProducts, preflightFailure, preflightGate } from "./gate-preflight.ts";
import { auditSmokeScores, failedChecksFromResults, servedModelsFromResults, smokeScoresFromResults, type FailedChecks, type ServedModels } from "./gate-smoke.ts";


import { effectiveModel, GATE_SCHEMA, LOOP_MODELS, unauthorizedModels, type GateCase, type GateManifest, type GateModel } from "./gate-manifest.ts";

export { auditSmokeScores, smokeScoresFromResults, type SmokeScore } from "./gate-smoke.ts";

// The manifest and model rules live in gate-manifest.ts. Re-exported here because `gate.ts` is
// the loop's public surface for callers and tests, and moving those callers would restage files
// the repository's size gate already holds above its limit.
export { GATE_SCHEMA, LOOP_MODELS, effectiveModel, parseGateManifest, unauthorizedModels } from "./gate-manifest.ts";
export type { GateCase, GateManifest, GateModel, ReproductionRecord, ReproductionVerdict } from "./gate-manifest.ts";


type Correctness = { eligiblePairs: number; baselinePassRate: number | null; candidatePassRate: number | null };
type MetricSummary = { baselineMean: number | null; candidateMean: number | null };
type ComparisonsReport = {
	evalSets?: { evalSet: string; comparisons: { correctness: Correctness; totalTokens?: MetricSummary; totalMs?: MetricSummary; estimatedCostUsd?: MetricSummary }[] }[];
	diagnostics?: unknown[];
};

/**
 * `noisy` is a keep (control) case whose candidate failed, but not more often than the frozen
 * baseline did on the same pairs: the case showed its own background failure rate, not a
 * difference between the two products. It is not `held` either — the reading is "add samples
 * on this case", and a keep case whose baseline fails no longer meets its entry rule.
 */
export type GateCaseVerdict = "held" | "regressed" | "noisy" | "unknown";

/**
 * Verdict from pass counts on the same pairs. Only a keep case can be `noisy`: on a climb case
 * the baseline is expected to fail, so its failures say nothing about noise.
 */
export function verdictFromCounts(role: GateCase["role"] | undefined, pairs: number, baselinePass: number | null, candidatePass: number): Exclude<GateCaseVerdict, "unknown"> {
	const candidateFail = pairs - candidatePass;
	if (candidateFail <= 0) return "held";
	if (role === "control" && baselinePass !== null && candidateFail <= pairs - baselinePass) return "noisy";
	return "regressed";
}

export type GateCaseResult = {
	caseId: string;
	role: GateCase["role"];
	split?: GateCase["split"];
	/** Model actually used for both arms, so a per-case override stays visible in the artifacts. */
	model: GateModel;
	/** Recorded reproduction evidence carried into the summary, if any. */
	reproduction?: GateCase["reproduction"];
	verdict: GateCaseVerdict;
	pairs: number;
	expectedPairs: number;
	baselinePassRate: number | null;
	candidatePassRate: number | null;
	candidateMeanTokens: number | null;
	baselineMeanTokens: number | null;
	diagnostics: number;
	artifacts: string;
	reason?: string;
	/** The case's own version (`case-version.ts`), so samples of different case versions never pool. */
	caseVersion?: string;
	/** Which checks failed, per arm, so a failure can be traced to the check that decided it. */
	failedChecks?: FailedChecks;
	/** Models each arm's replies reported, so runs served by different models never pool. */
	servedModels?: ServedModels;
};

export function judgeGateCase(item: GateCase, repeats: number, artifacts: string, report: ComparisonsReport | undefined, model: GateModel = { provider: "", model: "" }): GateCaseResult {
	const version = caseVersion(item.caseId);
	const base = { caseId: item.caseId, role: item.role, ...(item.split ? { split: item.split } : {}), ...(version ? { caseVersion: version } : {}), model, reproduction: item.reproduction, expectedPairs: repeats, artifacts };
	const comparisons = report?.evalSets?.flatMap((set) => set.comparisons) ?? [];
	if (!report || comparisons.length !== 1) {
		return { ...base, verdict: "unknown", pairs: 0, baselinePassRate: null, candidatePassRate: null, candidateMeanTokens: null, baselineMeanTokens: null, diagnostics: report?.diagnostics?.length ?? 0, reason: report ? "expected exactly one baseline/candidate comparison" : "comparisons.json missing" };
	}
	const [comparison] = comparisons;
	const { eligiblePairs, baselinePassRate, candidatePassRate } = comparison.correctness;
	const diagnostics = report.diagnostics?.length ?? 0;
	const metrics = {
		pairs: eligiblePairs,
		baselinePassRate,
		candidatePassRate,
		candidateMeanTokens: comparison.totalTokens?.candidateMean ?? null,
		baselineMeanTokens: comparison.totalTokens?.baselineMean ?? null,
		diagnostics,
	};
	if (eligiblePairs < repeats || candidatePassRate === null) {
		return { ...base, ...metrics, verdict: "unknown", reason: `only ${eligiblePairs}/${repeats} scorable pairs (provider error, timeout or missing score)` };
	}
	const passes = (rate: number) => Math.round(rate * eligiblePairs);
	const verdict = verdictFromCounts(item.role, eligiblePairs, baselinePassRate === null ? null : passes(baselinePassRate), passes(candidatePassRate));
	if (verdict === "noisy") {
		const baselineFail = eligiblePairs - passes(baselinePassRate as number);
		return { ...base, ...metrics, verdict, reason: `candidate failed ${eligiblePairs - passes(candidatePassRate)} of ${eligiblePairs}, the frozen baseline ${baselineFail}: no difference between the products on these pairs; add samples, and requalify the case as keep (its baseline no longer passes every run)` };
	}
	return { ...base, ...metrics, verdict };
}

/**
 * What a holdout says about the fix. A holdout restates a mechanism the frozen baseline already
 * fails, so a candidate failure there is expected and "regressed" would misread it: the question
 * is whether the fix carried over, i.e. whether the candidate fails less than the baseline on
 * the same pairs. Equal failures mean the fix did not show on the restatement; with three pairs
 * that is a reason to add samples, not a conclusion.
 */
export type HoldoutReading = "generalizes" | "no-difference" | "worse" | "unknown";

export function holdoutReading(results: readonly Pick<GateCaseResult, "verdict" | "pairs" | "expectedPairs" | "baselinePassRate" | "candidatePassRate">[]): HoldoutReading {
	if (results.length === 0 || results.some((result) => result.pairs < result.expectedPairs || result.baselinePassRate === null || result.candidatePassRate === null)) return "unknown";
	const passes = (rate: number | null, pairs: number) => Math.round((rate ?? 0) * pairs);
	const baseline = results.reduce((sum, result) => sum + passes(result.baselinePassRate, result.pairs), 0);
	const candidate = results.reduce((sum, result) => sum + passes(result.candidatePassRate, result.pairs), 0);
	return candidate > baseline ? "generalizes" : candidate === baseline ? "no-difference" : "worse";
}

/** Holdout results are reported beside the verdict, so callers pass them separately. */
export function gateVerdict(results: readonly Pick<GateCaseResult, "verdict">[]): GateCaseVerdict {
	if (results.some((result) => result.verdict === "regressed")) return "regressed";
	if (results.some((result) => result.verdict === "unknown")) return "unknown";
	if (results.some((result) => result.verdict === "noisy")) return "noisy";
	return "held";
}

export type RunGateOptions = {
	evalsRoot: string;
	manifest: GateManifest;
	baselineProduct: string;
	candidateProduct: string;
	outDir: string;
	only?: string;
	/** `--repeats`: one count for every case, ahead of a case's own and the manifest's. */
	repeats?: number;
	/** Also run holdout cases. Off by default so tuning a fix never looks at them. */
	holdout?: boolean;
	env?: NodeJS.ProcessEnv;
	/** One pair per case plus a judge audit; not a sample, so it is never recorded as one. */
	smoke?: boolean;
};

/** Cases one run covers: the selection by id, minus holdouts unless they were asked for. */
export function selectGateCases(manifest: GateManifest, options: { only?: string; holdout?: boolean }): GateCase[] {
	const named = manifest.cases.filter((item) => !options.only || item.caseId === options.only);
	if (named.length === 0) throw new Error(`no gate case matches ${options.only}`);
	const cases = named.filter((item) => options.holdout || item.split !== "holdout");
	if (cases.length === 0) throw new Error(`${options.only} is a holdout case; pass --holdout to run it`);
	return cases;
}

/** Repetitions for one case: smoke is always one pair, then `--repeats`, the case, the manifest. */
export function repeatsFor(item: GateCase, options: { manifest: Pick<GateManifest, "repeats">; repeats?: number; smoke?: boolean }): number {
	return options.smoke ? 1 : options.repeats ?? item.repeats ?? options.manifest.repeats;
}

export function runGate(options: RunGateOptions): { verdict: GateCaseVerdict; holdoutReading?: HoldoutReading; results: GateCaseResult[]; summaryPath: string; smokeProblems: string[] } {
	for (const [label, path] of [["baseline", options.baselineProduct], ["candidate", options.candidateProduct]] as const) {
		if (!isAbsolute(path) || !existsSync(join(path, "runtime", "resolve-installed-pi.mjs"))) throw new Error(`${label} product must be an absolute rotom product directory: ${path}`);
	}
	if (resolve(options.baselineProduct) === resolve(options.candidateProduct)) throw new Error("baseline and candidate are the same directory; that is an A/A runner smoke, not a gate");
	const unauthorized = unauthorizedModels(options.manifest);
	if (unauthorized.length > 0) throw new Error(`the loop is authorized for ${LOOP_MODELS.join(" and ")} only; refused before any model call: ${unauthorized.join(", ")}`);
	// Both products are checked against their own lock and fork build before anything is spent:
	// last round's candidate arm installed an older archive than its product declared and only
	// failed once the baseline arm had already been paid for.
	const preflight = preflightGate([{ product: options.baselineProduct, label: "baseline" }, { product: options.candidateProduct, label: "candidate" }]);
	if (preflight.problems.length > 0) throw new Error(preflightFailure(preflight.problems));
	for (const line of describeProducts(preflight.products)) console.error(line);
	const cases = selectGateCases(options.manifest, options);
	mkdirSync(options.outDir, { recursive: true, mode: 0o700 });
	const results: GateCaseResult[] = [];
	const smokeProblems: string[] = [];
	for (const item of cases) {
		const model = effectiveModel(item, options.manifest);
		const repeats = repeatsFor(item, options);
		const artifacts = join(options.outDir, item.caseId);
		const env: NodeJS.ProcessEnv = {
			...(options.env ?? process.env),
			[item.enableEnv]: "1",
			[item.caseEnv]: item.caseId,
			[item.repeatsEnv]: String(repeats),
			ROTOM_EVAL_BASELINE_PRODUCT: options.baselineProduct,
			ROTOM_EVAL_CANDIDATE_PRODUCT: options.candidateProduct,
			ROTOM_EVAL_ARTIFACT_DIR: artifacts,
		};
		console.error(`[gate] ${item.caseId} (${item.role}) × ${repeats} on ${model.provider}/${model.model}${options.smoke ? " (smoke)" : ""} → ${artifacts}`);
		const run = spawnSync(join(options.evalsRoot, "bin", "eval"), ["--provider", model.provider, "--model", model.model, item.suite], {
			cwd: options.evalsRoot,
			env,
			stdio: "inherit",
		});
		if (run.error) console.error(`[gate] ${item.caseId}: ${run.error.message}`);
		const reportPath = join(artifacts, "comparisons.json");
		let report: ComparisonsReport | undefined;
		try {
			report = JSON.parse(readFileSync(reportPath, "utf8")) as ComparisonsReport;
		} catch {
			report = undefined;
		}
		let recorded: unknown;
		try {
			recorded = JSON.parse(readFileSync(join(artifacts, "vitest-results.json"), "utf8"));
		} catch {
			recorded = undefined;
		}
		const failedChecks = failedChecksFromResults(recorded);
		const servedModels = servedModelsFromResults(recorded);
		results.push({ ...judgeGateCase(item, repeats, artifacts, report, model), ...(failedChecks ? { failedChecks } : {}), ...(servedModels ? { servedModels } : {}) });
		if (options.smoke) {
			const scores = smokeScoresFromResults(recorded);
			// Both arms must score even though the smoke list may be one case: a baseline arm
			// that never scored hides a fixture the judge cannot read.
			if (scores.length < 2) smokeProblems.push(`${item.caseId}: only ${scores.length}/2 arm(s) recorded a score`);
			for (const problem of auditSmokeScores(scores).problems) smokeProblems.push(`${item.caseId}: ${problem}`);
		}
	}
	const verdict = gateVerdict(results.filter((result) => result.split !== "holdout"));
	const holdouts = results.filter((result) => result.split === "holdout");
	const reading = holdouts.length > 0 ? holdoutReading(holdouts) : undefined;
	const summaryPath = join(options.outDir, "gate-summary.json");
	const summary = {
		schema: GATE_SCHEMA,
		finishedAt: new Date().toISOString(),
		model: options.manifest.model,
		// Per-case overrides are listed once, so the summary names every model this run used.
		models: [...new Set(results.map((result) => `${result.model.provider}/${result.model.model}`))],
		// The run-wide default; a case with its own count records it in `expectedPairs`.
		repeats: options.smoke ? 1 : options.repeats ?? options.manifest.repeats,
		...(options.smoke ? { smoke: true, smokeOk: smokeProblems.length === 0, smokeProblems } : {}),
		baselineProduct: options.baselineProduct,
		candidateProduct: options.candidateProduct,
		products: preflight.products,
		verdict,
		...(reading ? { holdoutReading: reading } : {}),
		results,
	};
	writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
	return { verdict, ...(reading ? { holdoutReading: reading } : {}), results, summaryPath, smokeProblems };
}
