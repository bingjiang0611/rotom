/**
 * `loop catalog`: every eval case in one table, with how far each got on the loop's model, and
 * the few numbers that say how deep the case set is ("water level").
 *
 * Inputs are files already in Git: the case registry `loop/catalog/` (an index plus one file of
 * cases per suite, each case with its scenario and pass rule in plain words), the gate manifest,
 * committed gate records and the ledger. Gate cases take their stage from the manifest; every
 * other case states it in the registry. A check keeps the registry honest against the case
 * sources, so a case added to code without a registry row (or the reverse) fails CI.
 * It runs nothing and calls no model; its JSON holds ids, counts and repository paths only.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CaseStructure } from "./catalog-structure.ts";
import { effectiveModel, type GateManifest } from "./gate.ts";
import { recordSamples, type GateRecord } from "./records.ts";
import { baselineSentinel, type SentinelGroup } from "./baseline-sentinel.ts";
import type { LedgerEntry } from "./ledger.ts";

export const CATALOG_SCHEMA = "rotom-loop-catalog/v1";

/** Stages a registry row may state; gate stages come from the manifest. */
export const REGISTRY_STATUSES = ["untested", "ablation", "not-reproduced", "flaky-candidate", "reproduced", "retired"] as const;
export type RegistryStatus = (typeof REGISTRY_STATUSES)[number];
export type Stage = "climb" | "climb-flaky" | "keep" | "holdout" | RegistryStatus;

/** Display order, deepest first, with the words the dashboard and the text view use. */
export const STAGES: readonly { stage: Stage; name: string; meaning: string }[] = [
	{ stage: "climb", name: "爬坡·能区分", meaning: "在 gate 里；旧版本每 3 次至少失败 2 次，修好后能看出变化" },
	{ stage: "climb-flaky", name: "爬坡·不稳定", meaning: "在 gate 里；旧版本有时失败，但达不到“3 次至少失败 2 次”" },
	{ stage: "holdout", name: "留出", meaning: "爬坡用例换个说法重写的版本，只在最后判定时跑，检查修复是不是只对原措辞有效" },
	{ stage: "keep", name: "保持", meaning: "在 gate 里；旧版本稳定通过，以后再失败就说明改坏了" },
	{ stage: "reproduced", name: "候选·已复现", meaning: "和旧版本对比过，旧版本每 3 次至少失败 2 次；等着进 gate 当爬坡用例" },
	{ stage: "flaky-candidate", name: "候选·不稳定", meaning: "和旧版本对比过，偶尔失败，没进 gate" },
	{ stage: "not-reproduced", name: "测过·未复现", meaning: "和旧版本对比过，没失败；可以补进保持集" },
	{ stage: "retired", name: "已退出", meaning: "曾在 gate 里，看不出改进，已移出" },
	{ stage: "ablation", name: "只做过消融", meaning: "只比过同一版本开/关某个功能，没和旧版本对比过" },
	{ stage: "untested", name: "未测", meaning: "有评分检查，但在 dfmodel 上没有测试记录" },
];

export type CatalogSuite = { id: string; family: string; sources: string[]; loop?: boolean; reuses?: string; notCases?: string[]; note?: string };
/** `scenario`: what the agent is given; `pass`: what it must do to pass. Both in plain words. */
export type CatalogCase = { suite: string; id: string; title: string; scenario: string; pass: string; family?: string; origin?: "harvest" | "variant" | "replay"; status?: RegistryStatus; evidence?: string; source?: string };
export type CatalogFamily = { name: string; about: string };
export type Catalog = {
	schema: typeof CATALOG_SCHEMA;
	targets: { climbProven: number; keepMax: number; holdoutPerClimb: number };
	families: Record<string, CatalogFamily>;
	suites: CatalogSuite[];
	cases: CatalogCase[];
	replays: Omit<CatalogCase, "suite">[];
};

function fail(message: string): never {
	throw new Error(`loop/catalog: ${message}`);
}

/** Reads `index.json` and `cases/<suite>.json` into one registry; a cases file for no suite is refused. */
export function readCatalog(directory: string): Catalog {
	const index = JSON.parse(readFileSync(join(directory, "index.json"), "utf8")) as Omit<Catalog, "cases">;
	const casesDir = join(directory, "cases");
	const suites = new Set((index.suites ?? []).map((suite) => suite.id));
	const files = existsSync(casesDir) ? readdirSync(casesDir).filter((name) => name.endsWith(".json")).sort() : [];
	for (const name of files) if (!suites.has(name.slice(0, -5))) fail(`cases/${name} names no suite in index.json`);
	const cases = (index.suites ?? []).flatMap((suite) => {
		const path = join(casesDir, `${suite.id}.json`);
		if (!existsSync(path)) return [];
		return (JSON.parse(readFileSync(path, "utf8")) as Omit<CatalogCase, "suite">[]).map((row) => ({ suite: suite.id, ...row }));
	});
	return parseCatalogValue({ ...index, cases } as Catalog);
}

export function parseCatalog(text: string): Catalog {
	return parseCatalogValue(JSON.parse(text) as Catalog);
}

function parseCatalogValue(value: Catalog): Catalog {
	if (value?.schema !== CATALOG_SCHEMA) fail(`schema must be ${CATALOG_SCHEMA}`);
	const families = new Set(Object.keys(value.families ?? {}));
	for (const [id, family] of Object.entries(value.families ?? {})) if (!family?.name || !family.about) fail(`family ${id} needs a name and an about line`);
	const suites = new Set<string>();
	for (const suite of value.suites ?? []) {
		if (suites.has(suite.id)) fail(`duplicate suite ${suite.id}`);
		suites.add(suite.id);
		if (!families.has(suite.family)) fail(`suite ${suite.id} has unknown family ${suite.family}`);
	}
	const keys = new Set<string>();
	const rows: (CatalogCase | Omit<CatalogCase, "suite">)[] = [...(value.cases ?? []), ...(value.replays ?? [])];
	for (const row of value.cases ?? []) {
		if (!suites.has(row.suite)) fail(`case ${row.id} names unknown suite ${row.suite}`);
		const key = `${row.suite}/${row.id}`;
		if (keys.has(key)) fail(`duplicate case ${key}`);
		keys.add(key);
	}
	for (const row of rows) {
		if (!/^[a-z][a-z0-9-]*$/u.test(row.id ?? "") || !row.title) fail(`every case needs a lowercase id and a title (${row.id})`);
		if (!row.scenario?.trim() || !row.pass?.trim()) fail(`case ${row.id} needs a scenario and a pass rule in plain words`);
		if (row.family !== undefined && !families.has(row.family)) fail(`case ${row.id} has unknown family ${row.family}`);
		if (row.status !== undefined && !REGISTRY_STATUSES.includes(row.status)) fail(`case ${row.id} has unknown status ${row.status}`);
	}
	for (const row of value.replays ?? []) if (!row.status || !row.family) fail(`replay ${row.id} needs a status and a family`);
	const targets = value.targets;
	if (![targets?.climbProven, targets?.keepMax, targets?.holdoutPerClimb].every((n) => Number.isSafeInteger(n) && n >= 0)) fail("targets must be whole numbers");
	return value;
}

/** Case ids a suite's sources declare: `id: "<id>"` fields and `task("<id>"` builders. */
export function scanCaseIds(source: string): string[] {
	return [...new Set([...source.matchAll(/(?:\bid: |\btask\()"([a-z][a-z0-9-]*)"/gu)].map((match) => match[1]!))];
}

/**
 * Problems that make the registry disagree with the code or the manifest; empty when it holds.
 * `read` returns a source file's text, relative to the evals package.
 */
export function checkCatalog(catalog: Catalog, manifest: GateManifest, read: (path: string) => string): string[] {
	const problems: string[] = [];
	for (const suite of catalog.suites) {
		const registered = catalog.cases.filter((row) => row.suite === suite.id).map((row) => row.id);
		if (suite.reuses) {
			if (registered.length > 0) problems.push(`${suite.id} reuses ${suite.reuses} and must list no cases of its own`);
			if (!catalog.suites.some((other) => other.id === suite.reuses)) problems.push(`${suite.id} reuses unknown suite ${suite.reuses}`);
			continue;
		}
		const ignored = new Set(suite.notCases ?? []);
		const declared = suite.sources.flatMap((path) => scanCaseIds(read(path))).filter((id) => !ignored.has(id));
		for (const id of new Set(declared)) if (!registered.includes(id)) problems.push(`${suite.id}/${id} is in the code but not in the catalog`);
		for (const id of registered) if (!declared.includes(id)) problems.push(`${suite.id}/${id} is in the catalog but not in the code`);
	}
	const gate = new Map(manifest.cases.map((item) => [item.caseId, item]));
	for (const item of manifest.cases) {
		const suite = item.suite.replace(/^cases\//u, "").replace(/\.eval\.ts$/u, "");
		if (!catalog.cases.some((row) => row.suite === suite && row.id === item.caseId)) problems.push(`gate case ${item.caseId} is not in the catalog under ${suite}`);
	}
	for (const row of catalog.cases) {
		const inGate = catalog.suites.find((suite) => suite.id === row.suite)?.loop === true && gate.has(row.id);
		if (inGate && row.status) problems.push(`${row.suite}/${row.id} is a gate case; its stage comes from gate.json, so the catalog must not state a status`);
		if (!inGate && !row.status) problems.push(`${row.suite}/${row.id} needs a status`);
	}
	const replays = new Set((manifest.replays ?? []).map((item) => item.id));
	for (const row of catalog.replays) if (!replays.has(row.id)) problems.push(`replay ${row.id} is not registered in gate.json`);
	for (const id of replays) if (!catalog.replays.some((row) => row.id === id)) problems.push(`gate.json replay ${id} is not in the catalog`);
	return problems;
}

export type CatalogRow = {
	key: string;
	suite: string;
	id: string;
	title: string;
	scenario: string;
	pass: string;
	family: string;
	familyName: string;
	origin: "synthetic" | "harvest" | "variant" | "replay";
	stage: Stage;
	stageName: string;
	inGate: boolean;
	/** A gate case whose frozen baseline fails often enough on the loop's model to show a fix: a proven climb case, or a holdout reproduced there. */
	discriminating: boolean;
	variantOf: string | null;
	evidence: string | null;
	source: string | null;
	/** Committed gate samples of this case on the loop's model, across machines and commits. */
	runs: number;
	pairs: number;
	baselineFail: number;
	candidateFail: number;
	/**
	 * Estimated chance that three runs in a row all pass (pass^3), from every pooled pair: the
	 * unbiased C(passes, 3) / C(pairs, 3). Null below three pairs. Reliability, not the mean.
	 */
	baselinePassHat3: number | null;
	candidatePassHat3: number | null;
	/** Pairs recorded with today's case version, and pairs recorded before cases carried one. */
	currentVersionPairs: number;
	unversionedPairs: number;
	lastRun: string | null;
	machines: string;
	ledgerMentions: number;
	/** What the case gives the agent and how it is scored; null for a private replay. */
	structure: CaseStructure | null;
};

export type CatalogReport = {
	schema: "rotom-loop-catalog-report/v1";
	date: string;
	model: string;
	rows: CatalogRow[];
	stages: { stage: Stage; name: string; meaning: string; count: number }[];
	families: { family: string; name: string; about: string; cases: number; baselineTested: number; inGate: number; discriminating: number }[];
	suites: { suite: string; family: string; cases: number; loop: boolean; note: string | null }[];
	runs: { machine: string; runId: string; date: string; caseId: string; verdict: string; pairs: number; baselinePass: number; candidatePass: number }[];
	/** Frozen-baseline pass rate over time per keep case: a shift there is the model/service, not rotom. */
	baselineSentinel: SentinelGroup[];
	level: {
		cases: number;
		modelTested: number;
		baselineTested: number;
		inGate: number;
		discriminating: number;
		climbProven: number;
		climbFlaky: number;
		keep: number;
		keepCandidates: number;
		holdout: number;
		targets: Catalog["targets"];
		gatePairs: number;
		gateRuns: number;
		/**
		 * Pass rate over every gate pair on this model, with a standard error clustered by case:
		 * pairs of one case share its difficulty, so treating them as independent understates it.
		 */
		gatePassRate: { baseline: number | null; candidate: number | null; baselineSE: number | null; candidateSE: number | null; cases: number };
		machines: string[];
		lastGate: string | null;
	};
};

const BASELINE_TESTED: ReadonlySet<Stage> = new Set(["climb", "climb-flaky", "keep", "holdout", "reproduced", "flaky-candidate", "not-reproduced", "retired"]);

/** Unbiased estimate of the chance that k runs in a row all pass, from c passes in n runs. */
export function passHatK(c: number, n: number, k: number): number | null {
	if (n < k) return null;
	let estimate = 1;
	for (let i = 0; i < k; i++) estimate *= (c - i) / (n - i);
	return Math.max(0, Math.round(estimate * 1000) / 1000);
}

/**
 * Pooled pass rate over every pair, and its standard error clustered by case (the cluster-robust
 * form with the G/(G-1) correction). One case is no cluster at all, so its error is null.
 */
export function clusteredPassRate(items: readonly { caseId: string; pairs: number; baselinePass: number; candidatePass: number }[]): { baseline: number | null; candidate: number | null; baselineSE: number | null; candidateSE: number | null; cases: number } {
	const byCase = new Map<string, { n: number; b: number; c: number }>();
	for (const item of items) {
		const group = byCase.get(item.caseId) ?? { n: 0, b: 0, c: 0 };
		group.n += item.pairs; group.b += item.baselinePass; group.c += item.candidatePass;
		byCase.set(item.caseId, group);
	}
	const groups = [...byCase.values()].filter((group) => group.n > 0);
	const total = groups.reduce((sum, group) => sum + group.n, 0);
	const round = (value: number) => Math.round(value * 1000) / 1000;
	const one = (pass: (group: { b: number; c: number }) => number) => {
		if (total === 0) return { rate: null, se: null };
		const rate = groups.reduce((sum, group) => sum + pass(group), 0) / total;
		if (groups.length < 2) return { rate: round(rate), se: null };
		const residual = groups.reduce((sum, group) => sum + (pass(group) - rate * group.n) ** 2, 0);
		return { rate: round(rate), se: round((Math.sqrt(residual) / total) * Math.sqrt(groups.length / (groups.length - 1))) };
	};
	const baseline = one((group) => group.b);
	const candidate = one((group) => group.c);
	return { baseline: baseline.rate, candidate: candidate.rate, baselineSE: baseline.se, candidateSE: candidate.se, cases: groups.length };
}

export function buildCatalog(input: { catalog: Catalog; manifest: GateManifest; records: readonly GateRecord[]; ledger: readonly LedgerEntry[]; now: Date; structures?: ReadonlyMap<string, CaseStructure>; caseVersions?: ReadonlyMap<string, string> }): CatalogReport {
	const { catalog, manifest, records, ledger } = input;
	const model = `${manifest.model.provider}/${manifest.model.model}`;
	const suites = new Map(catalog.suites.map((suite) => [suite.id, suite]));
	const gate = new Map(manifest.cases.map((item) => [item.caseId, item]));
	const ledgerText = ledger.map((entry) => `${entry.title}\n${entry.measurement}\n${entry.result}`);
	const mentions = (id: string) => ledgerText.filter((text) => new RegExp(`(?<![\\w-])${id}(?![\\w-])`, "u").test(text)).length;
	const samples = records.flatMap((record) => record.cases.filter((item) => item.model === model).map((item) => ({ record, item })));
	const sentinel = baselineSentinel(recordSamples(records));

	const gateStage = (caseId: string): { stage: Stage; evidence: string | null; discriminating: boolean } => {
		const item = gate.get(caseId)!;
		const own = effectiveModel(item, manifest);
		const record = (item.reproduction ?? []).find((entry) => entry.model === `${own.provider}/${own.model}`);
		const stage: Stage = item.split === "holdout" ? "holdout" : item.role === "control" ? "keep" : record?.verdict === "reproduced" ? "climb" : "climb-flaky";
		return { stage, evidence: record?.detail ?? null, discriminating: item.role === "reproduced" && record?.verdict === "reproduced" };
	};

	const rows: CatalogRow[] = [...catalog.cases, ...catalog.replays.map((row) => ({ ...row, suite: "replay" }))].map((row) => {
		const suite = suites.get(row.suite);
		const inGate = suite?.loop === true && gate.has(row.id);
		const { stage, evidence, discriminating } = inGate ? gateStage(row.id) : { stage: row.status!, evidence: row.evidence ?? null, discriminating: false };
		const family = row.family ?? suite?.family ?? "verification";
		const own = inGate ? samples.filter(({ item }) => item.caseId === row.id) : [];
		const pairs = own.reduce((sum, { item }) => sum + item.pairs, 0);
		const baselinePasses = own.reduce((sum, { item }) => sum + item.baselinePass, 0);
		const candidatePasses = own.reduce((sum, { item }) => sum + item.candidatePass, 0);
		const current = input.caseVersions?.get(row.id);
		return {
			key: `${row.suite}/${row.id}`,
			suite: row.suite,
			id: row.id,
			title: row.title,
			scenario: row.scenario,
			pass: row.pass,
			family,
			familyName: catalog.families[family]?.name ?? family,
			origin: row.origin ?? "synthetic",
			stage,
			stageName: STAGES.find((entry) => entry.stage === stage)!.name,
			inGate,
			discriminating,
			variantOf: inGate ? (gate.get(row.id)!.variantOf ?? null) : null,
			evidence,
			source: inGate ? gate.get(row.id)!.ledger : (row.source ?? null),
			runs: own.length,
			pairs,
			baselineFail: pairs - own.reduce((sum, { item }) => sum + item.baselinePass, 0),
			candidateFail: pairs - own.reduce((sum, { item }) => sum + item.candidatePass, 0),
			baselinePassHat3: passHatK(baselinePasses, pairs, 3),
			candidatePassHat3: passHatK(candidatePasses, pairs, 3),
			currentVersionPairs: own.filter(({ item }) => current !== undefined && item.caseVersion === current).reduce((sum, { item }) => sum + item.pairs, 0),
			unversionedPairs: own.filter(({ item }) => item.caseVersion === undefined).reduce((sum, { item }) => sum + item.pairs, 0),
			lastRun: own.map(({ record }) => record.recordedAt.slice(0, 10)).sort().at(-1) ?? null,
			machines: [...new Set(own.map(({ record }) => record.machine))].sort().join(" "),
			ledgerMentions: mentions(row.id),
			structure: input.structures?.get(`${row.suite}/${row.id}`) ?? null,
		};
	});

	const count = (stage: Stage) => rows.filter((row) => row.stage === stage).length;
	const familyIds = Object.keys(catalog.families);
	const gateSamples = samples.filter(({ item }) => gate.has(item.caseId));
	return {
		schema: "rotom-loop-catalog-report/v1",
		date: input.now.toISOString().slice(0, 10),
		model,
		rows,
		stages: STAGES.map((entry) => ({ ...entry, count: count(entry.stage) })),
		families: familyIds.map((family) => {
			const own = rows.filter((row) => row.family === family);
			return { family, name: catalog.families[family]!.name, about: catalog.families[family]!.about, cases: own.length, baselineTested: own.filter((row) => BASELINE_TESTED.has(row.stage)).length, inGate: own.filter((row) => row.inGate).length, discriminating: own.filter((row) => row.discriminating).length };
		}),
		suites: [...catalog.suites.map((suite) => ({ suite: suite.id, family: suite.family, cases: rows.filter((row) => row.suite === suite.id).length, loop: suite.loop === true, note: suite.note ?? null })), { suite: "replay", family: "verification", cases: catalog.replays.length, loop: false, note: "真实会话回放；事件内容只在本机私有目录，仓库只登记 id 与机制。" }],
		runs: samples.map(({ record, item }) => ({ machine: record.machine, runId: record.runId, date: record.recordedAt.slice(0, 10), caseId: item.caseId, verdict: item.verdict, pairs: item.pairs, baselinePass: item.baselinePass, candidatePass: item.candidatePass })).sort((left, right) => left.date.localeCompare(right.date) || left.runId.localeCompare(right.runId)),
		level: {
			cases: rows.length,
			modelTested: rows.filter((row) => row.stage !== "untested").length,
			baselineTested: rows.filter((row) => BASELINE_TESTED.has(row.stage)).length,
			inGate: rows.filter((row) => row.inGate).length,
			discriminating: rows.filter((row) => row.discriminating).length,
			climbProven: count("climb"),
			climbFlaky: count("climb-flaky"),
			keep: count("keep"),
			keepCandidates: count("not-reproduced"),
			holdout: count("holdout"),
			targets: catalog.targets,
			gatePairs: gateSamples.reduce((sum, { item }) => sum + item.pairs, 0),
			gateRuns: new Set(gateSamples.map(({ record }) => `${record.machine}:${record.runId}`)).size,
			gatePassRate: clusteredPassRate(gateSamples.map(({ item }) => item)),
			machines: [...new Set(gateSamples.map(({ record }) => record.machine))].sort(),
			lastGate: gateSamples.map(({ record }) => record.recordedAt.slice(0, 10)).sort().at(-1) ?? null,
		},
		baselineSentinel: sentinel,
	};
}

export function renderCatalog(report: CatalogReport): string {
	const { level } = report;
	const pct = (rate: number | null, se: number | null) => (rate === null ? "N/A" : `${(rate * 100).toFixed(1)}%${se === null ? "" : ` ± ${(se * 100).toFixed(1)}`}`);
	const lines = [
		`rotom eval catalog · ${report.date} · model ${report.model}`,
		"",
		`  cases                         ${level.cases} (each with a scoring check)`,
		`  tested on ${report.model.padEnd(19)} ${level.modelTested}`,
		`  frozen-baseline tested        ${level.baselineTested}`,
		`  in gate                       ${level.inGate} (climb ${level.climbProven + level.climbFlaky}, keep ${level.keep}, holdout ${level.holdout})`,
		`  discriminating                ${level.discriminating} (climb target ${level.targets.climbProven}, proven ${level.climbProven})`,
		`  keep                          ${level.keep} of at most ${level.targets.keepMax}; ${level.keepCandidates} not-reproduced cases could join`,
		`  gate samples on this model    ${level.gatePairs} pairs in ${level.gateRuns} runs on ${level.machines.join(", ") || "no machine"}${level.lastGate ? `, last ${level.lastGate}` : ""}`,
		`  gate pass rate (clustered SE) baseline ${pct(level.gatePassRate.baseline, level.gatePassRate.baselineSE)}, candidate ${pct(level.gatePassRate.candidate, level.gatePassRate.candidateSE)} over ${level.gatePassRate.cases} cases`,
		"",
		"Stages",
		...report.stages.map((entry) => `  ${String(entry.count).padStart(3)}  ${entry.stage.padEnd(16)} ${entry.name}`),
		"",
		"Families (cases / baseline-tested / in gate / discriminating)",
		...report.families.map((row) => `  ${row.family.padEnd(14)} ${String(row.cases).padStart(3)} / ${String(row.baselineTested).padStart(2)} / ${String(row.inGate).padStart(2)} / ${String(row.discriminating).padStart(2)}  ${row.name}`),
		"",
		"Cases",
		...report.rows.map((row) => `  ${row.stage.padEnd(16)} ${row.key}${row.runs ? `  (${row.pairs} pairs, baseline failed ${row.baselineFail}; pass^3 baseline ${row.baselinePassHat3 ?? "N/A"} candidate ${row.candidatePassHat3 ?? "N/A"}; ${row.currentVersionPairs} pairs on today's case version)` : ""}`),
		"",
		"Baseline sentinel (frozen baseline pass rate over time; a shift is the model/service, not rotom)",
		...(report.baselineSentinel.length === 0 ? ["  no frozen-baseline samples yet"] : report.baselineSentinel.map((group) => {
			const weeks = group.weeks.map((week) => `${week.week} ${week.rate === null ? "N/A" : `${Math.round(week.rate * 100)}%`}${week.outOfBand === true ? "*" : ""}`).join(", ");
			return `  ${group.caseId} (${group.servedModels.join("+") || "unrecorded"})${group.shifted ? " SHIFTED" : ""}: ${weeks}`;
		})),
		"",
		"Process indicators only: how deep the case set is, not whether the agent got better.",
	];
	return `${lines.join("\n")}\n`;
}
