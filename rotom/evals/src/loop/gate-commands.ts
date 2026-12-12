/**
 * The commands around one gate run: freeze a baseline, run the gate, pool its history, and
 * print where the loop stands. They share the manifest, the private history file and the
 * frozen-baseline pointer, so they live together instead of lengthening the argument switch.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { freezeBaseline, latestFrozen, type Run } from "./freeze.ts";
import { gateVerdict, holdoutReading, parseGateManifest, runGate, type GateCaseVerdict } from "./gate.ts";

/** Exit codes: 0 held, 1 regressed, 2 unknown, 3 noisy (not a regression, not a clean pass). */
const GATE_EXIT: Record<GateCaseVerdict, number> = { held: 0, regressed: 1, unknown: 2, noisy: 3 };
import { appendGateHistory, gateHistoryRecords, parseGateHistory, poolGateHistory } from "./gate-history.ts";
import { baselineSentinel } from "./baseline-sentinel.ts";
import { defaultLoopDir } from "./harvest-run.ts";
import { parseLedgerDir } from "./ledger.ts";
import { latestJudgeReview, readJudgeReviews } from "./judge-review.ts";
import { gateRecord, importLocalHistory, latestWeeklyRecords, machineName, productIdentity, readGateRecords, recordSamples, setMachineName, writeGateRecord, type Git } from "./records.ts";
import { buildStatus, parseWeeklySnapshot, renderStatus, type WeeklySnapshot } from "./status.ts";
import { parseWeeklyConfig } from "./weekly.ts";

type Deps = { repoRoot: string; evalsRoot: string };

/** History lives next to the other private loop artifacts, never in Git. */
const gateHistoryPath = (env: NodeJS.ProcessEnv = process.env) => join(defaultLoopDir(env), "gate-history.jsonl");

/** Candidate commit of the product under test; `unknown` when it is not a Git checkout. */
function commitOf(product: string): string {
	const run = spawnSync("git", ["-C", product, "rev-parse", "HEAD"], { encoding: "utf8" });
	const commit = run.status === 0 ? run.stdout.trim() : "";
	return /^[0-9a-f]{40}$/u.test(commit) ? commit : "unknown";
}

/** git and npm talk on stderr while they work; stdout is kept because `rev-parse` answers there. */
const run: Run = (command, args) => {
	const result = spawnSync(command, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
	return { status: result.status, stdout: result.stdout ?? "" };
};

/** git in a directory, stdout captured, stderr shown; the result shape `records.ts` expects. */
const gitIn = (directory: string): Git => (args) => {
	const result = spawnSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	return { status: result.status, stdout: result.stdout ?? "" };
};

/** Commit of a frozen baseline: its worktree HEAD, else the `frozen/<sha>/` directory it sat in. */
function baselineCommit(path: string): string {
	const commit = commitOf(path);
	return commit !== "unknown" ? commit : /\/frozen\/([0-9a-f]{40})\//u.exec(path)?.[1] ?? "unknown";
}

/** The newest `weekly-<date>/summary.json`, or nothing when no weekly report was ever written. */
function newestWeekly(loopDir: string): string | undefined {
	if (!existsSync(loopDir)) return undefined;
	const newest = readdirSync(loopDir).filter((name) => /^weekly-\d{4}-\d{2}-\d{2}$/u.test(name)).sort().at(-1);
	const path = newest ? join(loopDir, newest, "summary.json") : undefined;
	return path && existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export async function gateCommand(command: string, rest: string[], deps: Deps): Promise<number> {
	const manifestPath = join(deps.evalsRoot, "loop", "gate.json");
	const loopDir = defaultLoopDir();
	if (command === "freeze") {
		const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
		if (positionals.length !== 1) throw new Error("freeze needs exactly one commit, tag or branch: loop freeze <ref>");
		const frozen = freezeBaseline({ ref: positionals[0] as string, repoRoot: deps.repoRoot, loopDir, run });
		console.log(`frozen ${frozen.sha.slice(0, 12)} (${frozen.ref}) ${frozen.reused ? "reused, nothing reinstalled" : "installed"}`);
		console.log(`baseline: ${frozen.product}`);
		return 0;
	}
	if (command === "machine") {
		const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
		if (positionals.length > 1) throw new Error("machine takes at most one label: loop machine [name]");
		if (positionals[0]) setMachineName(loopDir, positionals[0]);
		console.log(machineName(loopDir) ?? "no machine label: run `loop machine <name>` once on this machine");
		return 0;
	}
	if (command === "records") {
		const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
		if (positionals[0] !== "import" || positionals.length !== 1) throw new Error("usage: loop records import");
		const machine = machineName(loopDir);
		if (!machine) throw new Error("set this machine's label first: loop machine <name>");
		const historyPath = gateHistoryPath();
		const history = existsSync(historyPath) ? parseGateHistory(readFileSync(historyPath, "utf8")) : [];
		const records = importLocalHistory({ history, machine, committed: readGateRecords(deps.evalsRoot), git: gitIn(deps.repoRoot), baselineCommit });
		for (const record of records) console.log(`recorded ${writeGateRecord(deps.evalsRoot, record)} (${record.cases.length} case(s); candidate fingerprinted from commit ${record.candidate.commit.slice(0, 12)}, uncommitted changes at run time are not visible)`);
		console.log(records.length === 0 ? "nothing to import: every local gate run is already in loop/results/" : `imported ${records.length} run(s); commit rotom/evals/loop/results/`);
		return 0;
	}
	if (command === "status") {
		// Committed records are the shared view across machines; this machine's private history only
		// tells how many of its runs are not committed yet.
		const committed = readGateRecords(deps.evalsRoot);
		const machine = machineName(loopDir);
		const historyPath = gateHistoryPath();
		const local = existsSync(historyPath) ? parseGateHistory(readFileSync(historyPath, "utf8")) : [];
		const recordedHere = new Set(committed.filter((record) => record.machine === machine).map((record) => record.runId));
		const unrecorded = new Set(local.map((sample) => sample.runId).filter((runId) => !recordedHere.has(runId))).size;
		const shared = latestWeeklyRecords(deps.evalsRoot);
		const latestReview = latestJudgeReview(readJudgeReviews(deps.evalsRoot));
		const newestShared = [...shared].sort((left, right) => left.generatedAt.localeCompare(right.generatedAt)).at(-1);
		const localWeekly = newestWeekly(loopDir);
		const weekly: WeeklySnapshot | undefined = newestShared
			? { generatedAt: newestShared.generatedAt, ...(newestShared.metricVersion ? { metricVersion: newestShared.metricVersion } : {}), turns: newestShared.overall.turns, per100: newestShared.overall.per100, records: newestShared.acceptance }
			: localWeekly === undefined ? undefined : parseWeeklySnapshot(localWeekly);
		const report = buildStatus({
			manifest: parseGateManifest(readFileSync(manifestPath, "utf8")),
			history: committed.length > 0 ? recordSamples(committed) : undefined,
			ledger: parseLedgerDir(join(deps.evalsRoot, "loop", "ledger"), deps.repoRoot),
			weekly,
			machines: shared.map((record) => ({ machine: record.machine, per100: record.overall.per100, turns: record.overall.turns, reportDate: record.generatedAt.slice(0, 10), ...(record.metricVersion ? { metricVersion: record.metricVersion } : {}) })),
			...(machine ? { unrecordedRuns: unrecorded } : {}),
			lastJudgeReview: latestReview?.reviewedAt ?? null,
			weeklyDay: parseWeeklyConfig(readFileSync(join(deps.evalsRoot, "loop", "weekly.json"), "utf8")).day,
			frozen: latestFrozen(loopDir),
			now: new Date(),
		});
		process.stdout.write(renderStatus(report));
		return 0;
	}
	if (command === "gate") {
		const { values } = parseArgs({
			args: rest,
			options: { baseline: { type: "string" }, candidate: { type: "string" }, case: { type: "string" }, repeats: { type: "string" }, out: { type: "string" }, smoke: { type: "boolean" }, holdout: { type: "boolean" }, model: { type: "string" } },
			allowNegative: false,
		});
		// Without --baseline the gate compares against the last frozen commit and says which one,
		// so a run is never judged against a baseline nobody named.
		// Every scored run is committed to loop/results/ under this machine's label, so the label is
		// checked before anything is spent. A smoke run is not a sample and needs none.
		const machine = machineName(loopDir);
		if (!machine && values.smoke !== true) throw new Error("set this machine's label once before a gate run: loop machine <name> (for example mac1)");
		const frozen = values.baseline ? undefined : latestFrozen(loopDir);
		const baseline = values.baseline ?? frozen?.product;
		if (!baseline) throw new Error("gate needs --baseline /absolute/frozen/rotom, or run `loop freeze <ref>` once first");
		if (frozen) console.error(`[gate] baseline: frozen ${frozen.sha.slice(0, 12)} (${frozen.ref})`);
		const manifest = parseGateManifest(readFileSync(manifestPath, "utf8"));
		const repeats = values.repeats === undefined ? undefined : Number(values.repeats);
		if (repeats !== undefined && (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 5)) throw new Error("--repeats must be an integer from 1 to 5");
		const candidateProduct = values.candidate ?? resolve(deps.evalsRoot, "..");
		const outDir = values.out ?? join(loopDir, `gate-${new Date().toISOString().replace(/[:.]/gu, "-")}`);
		const smoke = values.smoke === true;
		if (smoke && repeats !== undefined) throw new Error("--smoke always runs one pair per case; drop --repeats");
		// `--model` overrides the manifest default for every case, so a control can be sampled on a
		// second model without editing the committed manifest.
		const modelOverride = values.model === undefined ? undefined : String(values.model).split("/");
		if (modelOverride && (modelOverride.length !== 2 || !modelOverride[0] || !modelOverride[1])) throw new Error("--model must look like provider/model");
		const result = runGate({
			evalsRoot: deps.evalsRoot,
			manifest: { ...manifest, ...(modelOverride ? { model: { provider: modelOverride[0] as string, model: modelOverride[1] as string } } : {}) },
			baselineProduct: baseline,
			candidateProduct,
			only: values.case,
			...(repeats === undefined ? {} : { repeats }),
			holdout: values.holdout === true,
			outDir,
			smoke,
		});
		for (const item of result.results) {
			const rate = (value: number | null) => (value === null ? "N/A" : `${Math.round(value * 100)}%`);
			// A holdout prints its reading, not held/regressed: it is expected to fail on the baseline.
			const label = item.split === "holdout" ? holdoutReading([item]) : item.verdict;
			console.log(`${label.padEnd(13)} ${(item.split ?? item.role).padEnd(10)} ${item.caseId}  ${item.model.provider}/${item.model.model}  baseline=${rate(item.baselinePassRate)} candidate=${rate(item.candidatePassRate)} pairs=${item.pairs}/${item.expectedPairs}${item.reason ? `  (${item.reason})` : ""}`);
		}
		if (smoke) {
			console.log(`smoke: ${result.smokeProblems.length === 0 ? "ok" : "failed"}`);
			for (const problem of result.smokeProblems) console.log(`  - ${problem}`);
			console.log(`summary: ${result.summaryPath}`);
			return result.smokeProblems.length === 0 ? 0 : 1;
		}
		const historyPath = gateHistoryPath();
		const records = gateHistoryRecords({
			recordedAt: new Date().toISOString(),
			runId: outDir.split("/").at(-1) ?? outDir,
			candidateCommit: commitOf(candidateProduct),
			baselineProduct: resolve(baseline),
			candidateProduct: resolve(candidateProduct),
			results: result.results,
		});
		appendGateHistory(historyPath, records);
		const shared = gateRecord({
			machine: machine as string,
			runId: outDir.split("/").at(-1) ?? outDir,
			recordedAt: records[0]?.recordedAt ?? new Date().toISOString(),
			baseline: productIdentity(gitIn(deps.repoRoot), gitIn(resolve(baseline))),
			candidate: productIdentity(gitIn(deps.repoRoot), gitIn(resolve(candidateProduct))),
			results: result.results,
		});
		console.log(`gate: ${result.verdict} · ${result.summaryPath}`);
		// Reported, not folded in: a tuned case that improves while its holdout shows no difference
		// means the fix fits the case rather than the mechanism, a finding about the fix.
		if (result.holdoutReading) console.log(`holdout: ${result.holdoutReading} (candidate against baseline on the restated cases; not part of the verdict)`);
		console.log(`history: ${historyPath} (+${records.length} samples)`);
		console.log(`record: ${writeGateRecord(deps.evalsRoot, shared)} — commit it so other machines pool this run`);
		if (result.verdict === "noisy") console.log("noisy: a keep case failed on the candidate no more often than on the frozen baseline. Not a regression and not a clean pass: add samples on that case (gate --case <id> --repeats 5) and requalify it as keep.");
		return GATE_EXIT[result.verdict];
	}
	if (command === "baseline-sentinel") {
		// The frozen baseline runs as the baseline arm of every gate, so a move in its keep-case pass
		// rate over time is the model or service moving, not rotom. Reads committed records by default.
		const { values } = parseArgs({ args: rest, options: { since: { type: "string" }, case: { type: "string" }, history: { type: "string" }, local: { type: "boolean" }, "min-pairs": { type: "string" } } });
		const since = values.since ? new Date(values.since) : undefined;
		if (values.since && Number.isNaN(since!.getTime())) throw new Error("--since must be an ISO timestamp");
		let samples;
		if (values.local || values.history) {
			const historyPath = values.history ?? gateHistoryPath();
			if (!existsSync(historyPath)) throw new Error(`no gate history at ${historyPath}`);
			samples = parseGateHistory(readFileSync(historyPath, "utf8"));
		} else samples = recordSamples(readGateRecords(deps.evalsRoot));
		const minPairs = values["min-pairs"] ? Number(values["min-pairs"]) : undefined;
		if (minPairs !== undefined && (!Number.isSafeInteger(minPairs) || minPairs < 1)) throw new Error("--min-pairs must be a positive integer");
		const groups = baselineSentinel(samples, { since, caseId: values.case, minPairs });
		if (groups.length === 0) { console.log("no frozen-baseline samples"); return 0; }
		const pct = (rate: number | null) => (rate === null ? "N/A" : `${Math.round(rate * 1000) / 10}%`);
		const band = (b: { low: number; high: number } | null) => (b ? `[${pct(b.low)}, ${pct(b.high)}]` : "N/A");
		let shifted = false;
		for (const group of groups) {
			console.log(`${group.caseId} (case version ${group.caseVersion}, served by ${group.servedModels.join("+") || "unrecorded"})`);
			console.log(`  pooled: runs=${group.runs} pairs=${group.pairs} pass=${pct(group.rate)} 95% ${band(group.band)}`);
			for (const week of group.weeks) {
				const mark = week.outOfBand === true ? " ← shifted" : week.outOfBand === null ? " (too thin to judge)" : "";
				console.log(`  ${week.week}: ${week.pass}/${week.pairs} = ${pct(week.rate)} 95% ${band(week.band)}${mark}`);
			}
			if (group.shifted) shifted = true;
		}
		if (shifted) console.log("a baseline pass rate shifted: the model or service may have changed; do not read a week-over-week candidate change across that point as a rotom effect.");
		return shifted ? 3 : 0;
	}
	if (command === "gate-pool") {
		const { values } = parseArgs({ args: rest, options: { since: { type: "string" }, case: { type: "string" }, history: { type: "string" }, local: { type: "boolean" } } });
		if (!values.since) throw new Error("gate-pool needs --since <ISO time>");
		const since = new Date(values.since);
		if (Number.isNaN(since.getTime())) throw new Error("--since must be an ISO timestamp");
		// Default: committed records of every machine, pooled by product fingerprint. --local (or
		// --history) reads this machine's private history, pooled by commit and baseline path.
		let samples;
		if (values.local || values.history) {
			const historyPath = values.history ?? gateHistoryPath();
			if (!existsSync(historyPath)) throw new Error(`no gate history at ${historyPath}`);
			samples = parseGateHistory(readFileSync(historyPath, "utf8"));
		} else samples = recordSamples(readGateRecords(deps.evalsRoot));
		const pooled = poolGateHistory(samples, { since, caseId: values.case });
		if (pooled.length === 0) throw new Error(`no gate samples since ${since.toISOString()}`);
		for (const group of pooled) {
			const failures = (total: number, pass: number) => total - pass;
			const label = group.split === "holdout"
				? holdoutReading([{ verdict: group.verdict, pairs: group.pairs, expectedPairs: group.pairs, baselinePassRate: group.pairs ? group.baselinePass / group.pairs : null, candidatePassRate: group.pairs ? group.candidatePass / group.pairs : null }])
				: group.verdict;
			console.log(`${label.padEnd(13)} ${(group.split ?? group.role ?? "?").padEnd(10)} ${group.caseId} (case version ${group.caseVersion}, served by ${group.servedModel})`);
			console.log(`          runs=${group.runs} pairs=${group.pairs} baselineFail=${failures(group.pairs, group.baselinePass)} candidateFail=${failures(group.pairs, group.candidatePass)} unknownRuns=${group.unknownRuns}`);
			console.log(`          candidate=${group.candidateCommit} baseline=${group.baselineProduct} model=${group.model.provider}/${group.model.model} runs: ${group.runIds.join(", ")}`);
		}
		// Holdout groups are printed above but do not decide the exit code, as in a single run.
		const tuned = pooled.filter((group) => group.split !== "holdout");
		return GATE_EXIT[gateVerdict(tuned)];
	}
	return 64;
}
