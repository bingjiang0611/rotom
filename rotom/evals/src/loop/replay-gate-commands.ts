/**
 * The `replay-gate` command: the weekly check that the existing replay oracles still hold on the
 * daily product. The lookup half lives in `replay-gate.ts`; this file only wires arguments,
 * harvest incidents and the per-case loop together, so `cli.ts` stays a switch.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { parseGateManifest } from "./gate.ts";
import { replayIncident } from "./replay-run.ts";
import {
	countVerdicts,
	missingIncidentMessage,
	parseReplayCases,
	replayCaseSummaries,
	replayCasesDir,
	replayGateProducts,
	replayGateVerdict,
	resolveReplayIncident,
	validateReplayCase,
	type HarvestIncident,
	type ReplayGateResult,
} from "./replay-gate.ts";

export interface ReplayGateDeps {
	/** `~/.rotom/loop`, where harvests, cases and run artifacts live. */
	loopDir: string;
	homeDir: string;
	manifestPath: string;
	/** `YYYY-MM-DDTHH-MM-SS-mmmZ`, the run directory suffix. */
	stamp: string;
}

export async function replayGateCommand(rest: string[], deps: ReplayGateDeps): Promise<number> {
	const { values } = parseArgs({ args: rest, options: { product: { type: "string" }, candidate: { type: "string" }, "current-only": { type: "boolean" }, smoke: { type: "boolean" }, case: { type: "string" }, out: { type: "string" } } });
	const product = values.product ?? values.candidate;
	if (!product) throw new Error("replay-gate needs --product /absolute/product/rotom");
	const manifest = parseGateManifest(readFileSync(deps.manifestPath, "utf8"));
	const casesDir = replayCasesDir(deps.loopDir);
	const file = join(casesDir, "cases.json");
	if (!existsSync(file)) throw new Error(`no replay cases at ${file}; the case list is private and never committed`);
	const cases = parseReplayCases(readFileSync(file, "utf8"), casesDir);
	const registered = new Set((manifest.replays ?? []).map((item) => item.id));
	for (const item of cases) if (!registered.has(item.id)) throw new Error(`replay case ${item.id} is not registered in ${deps.manifestPath}; add its id and a de-identified mechanism first`);
	const selected = values.case ? cases.filter((item) => item.id === values.case) : cases;
	if (selected.length === 0) throw new Error(`no replay case ${values.case}`);
	const harvests = readdirSync(deps.loopDir).filter((name) => name.startsWith("harvest-")).sort();
	const newest = harvests.at(-1);
	if (!newest) throw new Error("no harvest artifact; run `loop harvest` first");
	const incidents = readFileSync(join(deps.loopDir, newest, "incidents.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as HarvestIncident & { kind: string });
	const outRoot = values.out ?? join(deps.loopDir, `replay-gate-${deps.stamp}`);
	const results: ReplayGateResult[] = [];
	let selectedCheck = "";
	const runCheck = ({ REPLAY_SESSION, REPLAY_CUT, VIEW_MODE }: { REPLAY_SESSION: string; REPLAY_CUT: string; VIEW_MODE: "before" | "after" }) => {
		// The check judges fixtures exactly as it judges a replay: same command, same variables, and
		// the same content checker beside it, so a check can judge what the tools returned.
		const base = mkdtempSync(join(tmpdir(), "rotom-replay-fixture-"));
		try {
			const contentCheck = join(base, "content-check.mjs");
			writeFileSync(contentCheck, readFileSync(new URL("./replay-content-check.mjs", import.meta.url), "utf8"), { mode: 0o700 });
			const probe = spawnSync("bash", [selectedCheck], { env: { ...process.env, REPLAY_SESSION, REPLAY_CUT, VIEW_MODE, REPLAY_CONTENT_CHECK: contentCheck }, stdio: "ignore" });
			return probe.status ?? 2;
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	};
	for (const item of selected) {
		const lookup = resolveReplayIncident(item, incidents);
		if (lookup.kind === "noLocator") throw new Error(missingIncidentMessage(item, newest));
		if (lookup.kind === "missingFile") {
			// The case is still registered, but nothing is left to replay it from: report it and go on,
			// so one stale locator does not cost the other cases their run.
			const detail = `the case's locator session file no longer exists, so there is nothing to replay`;
			results.push({ id: item.id, verdict: "unknown", detail, frozen: { pass: 0, fail: 0, unknown: 0 }, candidate: { pass: 0, fail: 0, unknown: 0 } });
			console.log(`unknown   ${item.id}  ${detail}: ${lookup.sessionFile}`);
			continue;
		}
		const incidentTimestamp = lookup.timestamp;
		selectedCheck = item.check;
		const validation = validateReplayCase(item, { session: lookup.session, cut: lookup.cut }, runCheck);
		if (!validation.usable) {
			// A check that cannot tell a correct answer from the failure makes every run of this case
			// meaningless, so the gate refuses the case instead of scoring the product with it.
			results.push({ id: item.id, verdict: "unknown", detail: `check unusable: ${validation.detail}`, frozen: { pass: 0, fail: 0, unknown: 0 }, candidate: { pass: 0, fail: 0, unknown: 0 } });
			console.log(`unknown   ${item.id}  check unusable: ${validation.detail}`);
			continue;
		}
		const modelText = item.model ? `${item.model.provider}/${item.model.model}` : String(lookup.kind === "harvest" ? lookup.detail?.model ?? "" : "");
		const [provider, model] = modelText.split("/");
		if (!provider || !model) throw new Error(`replay case ${item.id} records no model; add one to the case`);
		const frozen = item.frozen ?? resolve(deps.homeDir, ".local/share/rotom/releases", "0.1.27-main.50ccdc87/node_modules/rotom");
		const outcome = await replayIncident({
			incidentId: item.incident,
			sessionFile: lookup.session,
			cwd: (JSON.parse(readFileSync(lookup.session, "utf8").split("\n")[0] ?? "{}") as { cwd?: string }).cwd ?? "",
			incidentTimestamp,
			entryId: lookup.cut,
			products: replayGateProducts(resolve(product), frozen, values["current-only"]),
			repeats: values.smoke ? 1 : item.repeats ?? 1,
			outRoot,
			agentSource: join(deps.homeDir, ".pi", "agent"),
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
