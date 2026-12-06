import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { parseGateManifest } from "./gate.ts";
import { gateCommand } from "./gate-commands.ts";
import { reportCommand } from "./report-commands.ts";
import { USAGE } from "./usage.ts";
import { defaultLoopDir, defaultSessionsDir, harvest } from "./harvest-run.ts";
import { parseLedgerDir } from "./ledger.ts";
import { buildCatalog, checkCatalog, readCatalog, renderCatalog } from "./catalog.ts";
import { caseStructures } from "./catalog-structure.ts";
import { caseVersion } from "./case-version.ts";
import { readGateRecords } from "./records.ts";
import { failedChecksFromResults, type FailedChecks } from "./gate-smoke.ts";
import { checkClassifier, checkLabels, compareLabels, parseCorrectionLabels } from "./label-check.ts";
import { CLASSIFIER_VERSION, QUEUE_CONFIDENCE, readCache } from "./classifier.ts";
import { launcherComplete } from "./classifier-cli.ts";
import { originCheck, replayIncident } from "./replay-run.ts";
import { countVerdicts, parseReplayCases, replayCaseSummaries, replayCasesDir, replayGateVerdict, replayGateProducts, validateReplayCase, type ReplayGateResult } from "./replay-gate.ts";
import { readdirSync } from "node:fs";

const evalsRoot = resolve(import.meta.dirname, "../..");
const homeDir = () => process.env.HOME ?? homedir();
const repoRoot = resolve(evalsRoot, "../..");
export const GATE_MANIFEST = join(evalsRoot, "loop", "gate.json");
export const WEEKLY_CONFIG = join(evalsRoot, "loop", "weekly.json");
export const LEDGER = join(evalsRoot, "loop", "ledger");
export const CATALOG = join(evalsRoot, "loop", "catalog");


function stamp(): string {
	return new Date().toISOString().replace(/[:.]/gu, "-");
}

/** The private verdict cache; one file per machine, never in Git. */
const classifierCachePath = () => join(defaultLoopDir(), "classifier", "cache.jsonl");

function classifyOptions(limit: string | undefined, onlyLabels: string | undefined) {
	const max = limit === undefined ? undefined : Number(limit);
	if (max !== undefined && (!Number.isSafeInteger(max) || max < 0)) throw new Error("--classify-limit must be a whole number");
	const only = onlyLabels === undefined ? undefined : new Set(parseCorrectionLabels(readFileSync(onlyLabels, "utf8")).map((label) => label.id));
	return { complete: launcherComplete(resolve(evalsRoot, "..", "bin", "rotom-launcher")), cachePath: classifierCachePath(), ...(max === undefined ? {} : { limit: max }), ...(only ? { only } : {}) };
}

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	if (command === "harvest") {
		const { values } = parseArgs({
			args: rest,
			options: { sessions: { type: "string" }, out: { type: "string" }, days: { type: "string" }, since: { type: "string" }, "no-excerpts": { type: "boolean" }, classify: { type: "boolean" }, "classify-limit": { type: "string" }, "classify-only": { type: "string" } },
		});
		if (values.days && values.since) throw new Error("use --days or --since, not both");
		const days = values.days ? Number(values.days) : 28;
		if (!Number.isFinite(days) || days <= 0) throw new Error("--days must be a positive number");
		const since = values.since ? new Date(`${values.since}T00:00:00Z`) : new Date(Date.now() - days * 86_400_000);
		if (Number.isNaN(since.getTime())) throw new Error("--since must be YYYY-MM-DD");
		const result = await harvest({
			sessionsDir: values.sessions ?? defaultSessionsDir(),
			outRoot: values.out ?? defaultLoopDir(),
			since,
			excerpts: !values["no-excerpts"],
			...(values.classify ? { classify: classifyOptions(values["classify-limit"], values["classify-only"]) } : {}),
		});
		console.log(`sessions=${result.sessions.length} incidents=${result.incidents.length} skipped=${Object.entries(result.skipped).map(([reason, count]) => `${reason}:${count}`).join(",") || "0"}`);
		console.log(`report: ${join(result.outDir, "report.md")}`);
		return 0;
	}
	if (command === "weekly" || command === "versions") return reportCommand(command, rest, { repoRoot, evalsRoot, classify: (limit) => classifyOptions(limit, undefined) });
	if (command === "replay") {
		const { values } = parseArgs({
			args: rest,
			options: { incident: { type: "string" }, repeats: { type: "string" }, frozen: { type: "string" }, current: { type: "string" }, model: { type: "string" }, check: { type: "string" }, "origin-check": { type: "boolean" }, "origin-only": { type: "boolean" }, out: { type: "string" } },
		});
		if (!values.incident) throw new Error("replay needs --incident <sessionId:entryId>");
		const [sessionId, entryId] = values.incident.split(":");
		if (!sessionId || !entryId) throw new Error("--incident must look like <sessionId>:<entryId>");
		const repeats = values.repeats === undefined ? 1 : Number(values.repeats);
		if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10) throw new Error("--repeats must be an integer from 1 to 10");
		const loopDir = defaultLoopDir();
		const harvests = readdirSync(loopDir).filter((name) => name.startsWith("harvest-")).sort();
		const newest = harvests.at(-1);
		if (!newest) throw new Error(`no harvest artifact in ${loopDir}; run \`loop harvest\` first`);
		const incidents = readFileSync(join(loopDir, newest, "incidents.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { kind: string; sessionId: string; sessionFile: string; entryId: string; timestamp: string; detail: Record<string, unknown> });
		const incident = incidents.find((item) => item.sessionId === sessionId && item.entryId === entryId);
		if (!incident) throw new Error(`no incident ${values.incident} in ${join(loopDir, newest)}`);
		if (incident.kind !== "user_correction" && incident.kind !== "user_repeat") throw new Error(`incident ${values.incident} is ${incident.kind}; only user_correction and user_repeat are replayable`);
		const modelText = values.model ?? String(incident.detail.model ?? "");
		const [provider, model] = modelText.split("/");
		if (!provider || !model) throw new Error("the incident records no model; pass --model provider/model");
		const frozen = values.frozen ?? resolve(homeDir(), ".local/share/rotom/releases", "0.1.27-main.50ccdc87/node_modules/rotom");
		const products = [{ label: "frozen", directory: frozen }];
		if (values.current) products.push({ label: "current", directory: resolve(values.current) });
		if (values["origin-check"]) {
			const judged = await originCheck({ sessionFile: incident.sessionFile, entryId: incident.entryId, ...(values.check ? { check: values.check } : {}) });
			console.log(`origin: ${judged.verdict}${judged.verdict === "pass" ? " (harvest false positive: the original run satisfied the check, so no replay)" : ""}`);
			if (judged.verdict === "pass") return 0;
			// `--repeats 0` judges the original run only: no model call is spent on the event.
			if (values["origin-only"]) return 0;
		}
		const outcome = await replayIncident({
			incidentId: values.incident,
			sessionFile: incident.sessionFile,
			cwd: (JSON.parse(readFileSync(incident.sessionFile, "utf8").split("\n")[0] ?? "{}") as { cwd?: string }).cwd ?? "",
			incidentTimestamp: incident.timestamp,
			entryId: incident.entryId,
			products,
			repeats,
			outRoot: values.out ?? loopDir,
			agentSource: join(homeDir(), ".pi", "agent"),
			model: { provider, model },
			...(values.check ? { check: values.check } : {}),
		});
		for (const run of outcome.runs) {
			const usage = run.stats.usage;
			console.log(`${run.label} run ${run.repeat}: exit=${run.exitCode ?? "signal"} check=${run.check} assistant=${run.stats.assistantMessages} toolCalls=${run.stats.toolCalls} usage=input ${usage.input} output ${usage.output} cacheRead ${usage.cacheRead} cacheWrite ${usage.cacheWrite} refusals=${run.refusals.length}${run.failed ? " FAILED" : ""}`);
			const names = Object.entries(run.stats.toolCallNames).sort((left, right) => right[1] - left[1]).map(([name, count]) => `${name}=${count}`).join(" ");
			if (names) console.log(`  tools: ${names}`);
		}
		for (const { label, admission } of outcome.admissions) console.log(`${label}: ${admission.verdict} (pass ${admission.passed}, fail ${admission.failed}, unknown ${admission.unknown} of ${admission.total})`);
		console.log(`replay: ${outcome.outDir}`);
		return 0;
	}
	if (command === "replay-gate") {
		const { values } = parseArgs({ args: rest, options: { product: { type: "string" }, candidate: { type: "string" }, "current-only": { type: "boolean" }, smoke: { type: "boolean" }, case: { type: "string" }, out: { type: "string" } } });
		const product = values.product ?? values.candidate;
		if (!product) throw new Error("replay-gate needs --product /absolute/product/rotom");
		const manifest = parseGateManifest(readFileSync(GATE_MANIFEST, "utf8"));
		const casesDir = replayCasesDir(defaultLoopDir());
		const file = join(casesDir, "cases.json");
		if (!existsSync(file)) throw new Error(`no replay cases at ${file}; the case list is private and never committed`);
		const cases = parseReplayCases(readFileSync(file, "utf8"), casesDir);
		const registered = new Set((manifest.replays ?? []).map((item) => item.id));
		for (const item of cases) if (!registered.has(item.id)) throw new Error(`replay case ${item.id} is not registered in ${GATE_MANIFEST}; add its id and a de-identified mechanism first`);
		const selected = values.case ? cases.filter((item) => item.id === values.case) : cases;
		if (selected.length === 0) throw new Error(`no replay case ${values.case}`);
		const harvests = readdirSync(defaultLoopDir()).filter((name) => name.startsWith("harvest-")).sort();
		const newest = harvests.at(-1);
		if (!newest) throw new Error("no harvest artifact; run `loop harvest` first");
		const incidents = readFileSync(join(defaultLoopDir(), newest, "incidents.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { kind: string; sessionId: string; sessionFile: string; entryId: string; timestamp: string; detail: Record<string, unknown> });
		const outRoot = values.out ?? join(defaultLoopDir(), `replay-gate-${stamp()}`);
		const results: ReplayGateResult[] = [];
		let selectedCheck = "";
		const runCheck = ({ REPLAY_SESSION, REPLAY_CUT, VIEW_MODE }: { REPLAY_SESSION: string; REPLAY_CUT: string; VIEW_MODE: "before" | "after" }) => {
			// The check judges fixtures exactly as it judges a replay: same command, same variables.
			const probe = spawnSync("bash", [selectedCheck], { env: { ...process.env, REPLAY_SESSION, REPLAY_CUT, VIEW_MODE }, stdio: "ignore" });
			return probe.status ?? 2;
		};
		for (const item of selected) {
			const [sessionId, entryId] = item.incident.split(":");
			const incident = incidents.find((entry) => entry.sessionId === sessionId && entry.entryId === entryId);
			if (!incident) throw new Error(`replay case ${item.id}: no incident ${item.incident} in the newest harvest`);
			selectedCheck = item.check;
			const validation = validateReplayCase(item, { session: incident.sessionFile, cut: incident.entryId }, runCheck);
			if (!validation.usable) {
				// A check that cannot tell a correct answer from the failure makes every run of this case
				// meaningless, so the gate refuses the case instead of scoring the product with it.
				results.push({ id: item.id, verdict: "unknown", detail: `check unusable: ${validation.detail}`, frozen: { pass: 0, fail: 0, unknown: 0 }, candidate: { pass: 0, fail: 0, unknown: 0 } });
				console.log(`unknown   ${item.id}  check unusable: ${validation.detail}`);
				continue;
			}
			const modelText = item.model ? `${item.model.provider}/${item.model.model}` : String(incident.detail.model ?? "");
			const [provider, model] = modelText.split("/");
			if (!provider || !model) throw new Error(`replay case ${item.id} records no model; add one to the case`);
			const frozen = item.frozen ?? resolve(homeDir(), ".local/share/rotom/releases", "0.1.27-main.50ccdc87/node_modules/rotom");
			const outcome = await replayIncident({
				incidentId: item.incident,
				sessionFile: incident.sessionFile,
				cwd: (JSON.parse(readFileSync(incident.sessionFile, "utf8").split("\n")[0] ?? "{}") as { cwd?: string }).cwd ?? "",
				incidentTimestamp: incident.timestamp,
				entryId: incident.entryId,
				products: replayGateProducts(resolve(product), frozen, values["current-only"]),
				repeats: values.smoke ? 1 : item.repeats ?? 1,
				outRoot,
				agentSource: join(homeDir(), ".pi", "agent"),
				model: { provider, model },
				check: item.check,
			});
			const frozenCounts = countVerdicts(outcome.runs.filter((run) => run.label === "frozen"));
			const candidateRuns = outcome.runs.filter((run) => run.label === "candidate");
			const candidateCounts = countVerdicts(candidateRuns);
			const verdict = replayGateVerdict(frozenCounts, candidateCounts, values["current-only"]);
			const notStarted = candidateRuns.filter((run) => run.failed).length;
			const detail = notStarted > 0
				? `${notStarted} of ${candidateRuns.length} candidate runs did not start`
				: verdict === "regressed" ? `the failure is back on ${candidateCounts.fail} of ${candidateRuns.length} runs`
					: verdict === "held" ? `candidate satisfied the check on all ${candidateCounts.pass} runs`
						: !values["current-only"] && frozenCounts.fail === 0 ? "the frozen product no longer fails this case" : "a run did not produce a verdict";
			results.push({ id: item.id, verdict, detail, frozen: frozenCounts, candidate: candidateCounts });
			console.log(`${verdict.padEnd(9)} ${item.id}  frozen ${frozenCounts.pass}/${frozenCounts.fail}/${frozenCounts.unknown} candidate ${candidateCounts.pass}/${candidateCounts.fail}/${candidateCounts.unknown}  ${detail}`);
		}
		const outDir = join(outRoot, "replay-gate-summary.json");
		writeFileSync(outDir, `${JSON.stringify({ product: resolve(product), currentOnly: values["current-only"] ?? false, cases: results, registered: replayCaseSummaries(cases) }, null, "\t")}\n`, { mode: 0o600 });
		console.log(`replay-gate${values["current-only"] ? " (current-only)" : ""}: ${results.some((item) => item.verdict === "regressed") ? "regressed" : results.some((item) => item.verdict === "unknown") ? "unknown" : "held"} · ${outDir}`);
		return results.some((item) => item.verdict === "regressed") ? 1 : results.some((item) => item.verdict === "unknown") ? 2 : 0;
	}
	if (command === "gate" || command === "gate-pool" || command === "freeze" || command === "status" || command === "machine" || command === "records") return gateCommand(command, rest, { repoRoot, evalsRoot });
	if (command === "catalog") {
		const { values } = parseArgs({ args: rest, options: { json: { type: "boolean" } } });
		const catalog = readCatalog(CATALOG);
		const manifest = parseGateManifest(readFileSync(GATE_MANIFEST, "utf8"));
		const read = (path: string) => readFileSync(join(evalsRoot, path), "utf8");
		const glossary = JSON.parse(readFileSync(join(CATALOG, "checks.json"), "utf8")) as Record<string, string>;
		const { structures, problems: structureProblems } = await caseStructures(catalog, glossary, read);
		const problems = [...checkCatalog(catalog, manifest, read), ...structureProblems];
		for (const problem of problems) console.error(`catalog: ${problem}`);
		if (problems.length > 0) return 1;
		const caseVersions = new Map(manifest.cases.flatMap((item) => { const version = caseVersion(item.caseId); return version ? [[item.caseId, version] as const] : []; }));
		const report = buildCatalog({ catalog, manifest, records: readGateRecords(evalsRoot), ledger: parseLedgerDir(LEDGER, repoRoot), now: new Date(), structures, caseVersions });
		process.stdout.write(values.json ? `${JSON.stringify(report, null, "\t")}\n` : renderCatalog(report));
		return 0;
	}
	if (command === "classify-check") {
		const { values } = parseArgs({ args: rest, options: { labels: { type: "string" }, cache: { type: "string" } } });
		if (!values.labels) throw new Error("classify-check needs --labels <private label file>");
		const result = checkClassifier(parseCorrectionLabels(readFileSync(values.labels, "utf8")), readCache(values.cache ?? classifierCachePath()), QUEUE_CONFIDENCE);
		const pct = (value: number | null) => (value === null ? "N/A" : `${Math.round(value * 1000) / 10}%`);
		console.log(`classifier ${CLASSIFIER_VERSION}: labels ${result.labels}, judged ${result.judged}, not judged yet ${result.notJudged}`);
		console.log(`recall ${pct(result.recall)} (${result.truePositive} of ${result.labeledCorrections} labeled corrections)`);
		console.log(`precision ${pct(result.precision)} (${result.truePositive} of ${result.judgedCorrection} judged corrections)`);
		console.log(`triage queue (confidence >= ${QUEUE_CONFIDENCE}) precision ${pct(result.queue.precision)} (${result.queue.truePositive} of ${result.queue.judged})`);
		console.log(`without boundary labels (${result.labels - result.withoutBoundary.labels} left out): recall ${pct(result.withoutBoundary.recall)}, precision ${pct(result.withoutBoundary.precision)}`);
		for (const id of result.missed) console.log(`  missed ${id}`);
		for (const id of result.falseHits) console.log(`  false ${id}`);
		return 0;
	}
	if (command === "gate-checks") {
		// Local gate run directories (`<loop dir>/gate-*/<case>/vitest-results.json`) plus committed
		// records that carry failedChecks: which check decided each failure, names and counts only.
		const { values } = parseArgs({ args: rest, options: { dir: { type: "string", multiple: true } } });
		const loopDir = defaultLoopDir();
		const dirs = values.dir ?? (existsSync(loopDir) ? readdirSync(loopDir).filter((name) => name.startsWith("gate-")).map((name) => join(loopDir, name)) : []);
		const tally = new Map<string, FailedChecks>();
		const add = (caseId: string, checks: FailedChecks) => {
			const into = tally.get(caseId) ?? { baseline: { scored: 0, failed: {} }, candidate: { scored: 0, failed: {} } };
			for (const arm of ["baseline", "candidate"] as const) {
				into[arm].scored += checks[arm].scored;
				for (const [name, count] of Object.entries(checks[arm].failed)) into[arm].failed[name] = (into[arm].failed[name] ?? 0) + count;
			}
			tally.set(caseId, into);
		};
		let runs = 0;
		for (const dir of dirs) {
			if (!existsSync(dir)) continue;
			for (const caseId of readdirSync(dir)) {
				const path = join(dir, caseId, "vitest-results.json");
				if (!existsSync(path)) continue;
				let checks: FailedChecks | undefined;
				try { checks = failedChecksFromResults(JSON.parse(readFileSync(path, "utf8"))); } catch { checks = undefined; }
				if (checks) { add(caseId, checks); runs++; }
			}
		}
		const local = runs;
		for (const record of readGateRecords(evalsRoot)) for (const item of record.cases) if (item.failedChecks) { add(item.caseId, item.failedChecks); runs++; }
		console.log(`${runs} case runs read (${local} from local gate directories, ${runs - local} from committed records); a local run that was also committed is counted twice`);
		for (const [caseId, checks] of [...tally].sort(([a], [b]) => a.localeCompare(b))) {
			console.log(caseId);
			for (const arm of ["baseline", "candidate"] as const) {
				const failed = Object.entries(checks[arm].failed).sort((x, y) => y[1] - x[1]).map(([name, count]) => `${name} ${count}`).join(", ");
				console.log(`  ${arm.padEnd(9)} scored ${checks[arm].scored}; failed checks: ${failed || "none"}`);
			}
		}
		return 0;
	}
	if (command === "label-agree") {
		const { values } = parseArgs({ args: rest, options: { a: { type: "string" }, b: { type: "string" }, cache: { type: "string" } } });
		if (!values.a || !values.b) throw new Error("label-agree needs --a <first label file> --b <second label file>");
		const result = compareLabels(parseCorrectionLabels(readFileSync(values.a, "utf8")), parseCorrectionLabels(readFileSync(values.b, "utf8")));
		const pct = (value: number | null) => (value === null ? "N/A" : `${Math.round(value * 1000) / 10}%`);
		const num = (value: number | null) => (value === null ? "N/A" : value.toFixed(3));
		console.log(`labeled by both ${result.both}; only A ${result.onlyA}; only B ${result.onlyB}`);
		console.log(`A TP / B TP ${result.tpTp}, A TP / B FP ${result.tpFp}, A FP / B TP ${result.fpTp}, A FP / B FP ${result.fpFp}`);
		console.log(`observed agreement ${pct(result.observed)}, Cohen's kappa ${num(result.kappa)}`);
		console.log(`agreement on corrections ${pct(result.positiveAgreement)}, on non-corrections ${pct(result.negativeAgreement)}`);
		for (const [subtype, count] of Object.entries(result.disagreementsBySubtype).sort((x, y) => y[1] - x[1])) console.log(`disagreements with A subtype ${subtype}: ${count}`);
		const check = checkClassifier(result.consensus, readCache(values.cache ?? classifierCachePath()), QUEUE_CONFIDENCE);
		console.log(`classifier ${CLASSIFIER_VERSION} on the ${result.consensus.length} agreed labels (judged ${check.judged}): recall ${pct(check.recall)} (${check.truePositive} of ${check.labeledCorrections}), precision ${pct(check.precision)} (${check.truePositive} of ${check.judgedCorrection})`);
		// Ids stay on this terminal: they name local sessions and never go into a report.
		for (const id of result.disagreements) console.log(`  disagree ${id}`);
		return 0;
	}
	if (command === "label-check") {
		const { values } = parseArgs({ args: rest, options: { labels: { type: "string" }, harvest: { type: "string" } } });
		if (!values.labels) throw new Error("label-check needs --labels <private label file>");
		const loopDir = defaultLoopDir();
		const harvestDir = values.harvest ?? join(loopDir, readdirSync(loopDir).filter((name) => name.startsWith("harvest-")).sort().at(-1) ?? "");
		const lines = (name: string) => readFileSync(join(harvestDir, name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
		const hits = lines("incidents.jsonl").filter((item) => item.kind === "user_correction").map((item) => ({ sessionId: String(item.sessionId), entryId: String(item.entryId) }));
		const sessions = new Set(lines("sessions.jsonl").map((item) => String(item.sessionId)));
		const result = checkLabels(parseCorrectionLabels(readFileSync(values.labels, "utf8")), hits, sessions);
		const pct = (value: number | null) => (value === null ? "N/A" : `${Math.round(value * 1000) / 10}%`);
		console.log(`labels covered ${result.covered}, outside this harvest ${result.notCovered}`);
		console.log(`true corrections: kept ${result.tpKept}, lost ${result.tpLost} (recall on labels ${pct(result.labeledRecall)})`);
		console.log(`false hits: kept ${result.fpKept}, removed ${result.fpRemoved} (precision on labeled hits ${pct(result.labeledPrecision)})`);
		console.log(`unlabeled hits: ${result.unlabeledHits.length} (label these before reading precision as final)`);
		// Ids stay on this terminal: they name local sessions and never go into a report.
		for (const id of result.lostTp) console.log(`  lost TP ${id}`);
		for (const id of result.keptFp) console.log(`  kept FP ${id}`);
		for (const id of result.unlabeledHits) console.log(`  unlabeled ${id}`);
		return 0;
	}
	if (command === "ledger") {
		const entries = parseLedgerDir(LEDGER, repoRoot);
		for (const entry of entries) console.log(`${entry.date}  ${entry.change.padEnd(9)} ${entry.evidence.padEnd(15)} ${entry.decision.padEnd(8)} ${entry.title}`);
		console.log(`${entries.length} entries; ${entries.filter((entry) => entry.evidence === "improved").length} with measured improvement`);
		return 0;
	}
	console.error(USAGE);
	return command === undefined || command === "help" || command === "--help" ? 0 : 64;
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	},
);
