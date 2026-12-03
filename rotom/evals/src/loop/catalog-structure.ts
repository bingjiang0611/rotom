/**
 * What each eval case is made of, for the catalog: the turns the agent is given, its tools and
 * allowed commands, the files prepared before the run (and any that arrive between turns), and the
 * checks that score it. Continuation cases are read from their definitions, so the breakdown is
 * the one the gate runs. Other suites define cases inline in their eval files with harness code
 * around them, so only their prompts are read from the source text, with a pointer to the line.
 * Everything here is synthetic fixture content already in the public repository.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { REPLAY_TASKS, REPLAY_TOOLS } from "../compaction-offload-cases.ts";
import { continuationCases, type ContinuationCase } from "../continuation-cases.ts";
import { ownershipHandoffCases, ownershipOutputInstruction, scoreOwnershipHandoff } from "../ownership-handoff-cases.ts";
import { qualityRegressionTasks } from "../quality-regressions.ts";
import { BASE_TOOLS, SUBAGENT_TOOLS, subagentAbCases } from "../subagent-ab-cases.ts";
import type { Catalog } from "./catalog.ts";

/** Longest file text kept per file, and per case in all; the rest is marked truncated. */
export const FILE_TEXT_LIMIT = 1500;
export const CASE_TEXT_BUDGET = 12000;
/** Files listed per case; a larger fixture shows its first files and its total count. */
export const FILE_LIST_LIMIT = 40;

export type StructureFile = { path: string; bytes: number; text: string; truncated: boolean };

export type CaseStructure = {
	/** Where the case is defined, relative to the evals package. */
	source: { file: string; line: number } | null;
	/** True when read from the case definition itself; false when only prompts were read from source. */
	full: boolean;
	level: string | null;
	turns: { prompt: string; arrives: StructureFile[]; compactAfter: boolean }[];
	tools: string[];
	commands: string[];
	editable: string[];
	fixture: StructureFile[];
	/** Files in the whole fixture, which can exceed the ones listed. */
	fixtureCount: number;
	observe: string[];
	reply: "json" | null;
	settings: string | null;
	/** Scoring checks in the order the scorer reports them; `about` comes from loop/catalog/checks.json. */
	checks: { name: string; about: string | null }[];
	/** A check written as code (an acceptance script), shown as is. */
	checkCode: string | null;
};

const fileOf = (path: string, text: string): StructureFile => ({
	path,
	bytes: Buffer.byteLength(text),
	text: text.length > FILE_TEXT_LIMIT ? text.slice(0, FILE_TEXT_LIMIT) : text,
	truncated: text.length > FILE_TEXT_LIMIT,
});

/** A fixture listing within the per-case budget: past it, files keep their name and size only. */
function fixtureOf(files: Readonly<Record<string, string>>): Pick<CaseStructure, "fixture" | "fixtureCount"> {
	let budget = CASE_TEXT_BUDGET;
	const entries = Object.entries(files);
	const fixture = entries.slice(0, FILE_LIST_LIMIT).map(([path, text]) => {
		const file = fileOf(path, text);
		if (file.text.length > budget) return { ...file, text: "", truncated: true };
		budget -= file.text.length;
		return file;
	});
	return { fixture, fixtureCount: entries.length };
}

const empty = (source: CaseStructure["source"]): CaseStructure => ({ source, full: true, level: null, turns: [], tools: [], commands: [], editable: [], fixture: [], fixtureCount: 0, observe: [], reply: null, settings: null, checks: [], checkCode: null });
const turnsOf = (prompts: readonly string[]) => prompts.map((prompt) => ({ prompt, arrives: [], compactAfter: false }));

function listFiles(root: string): Map<string, string> {
	const files = new Map<string, string>();
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		files.set(relative(root, path), readFileSync(path, "utf8"));
	}
	return files;
}

/** Check names as the scorer reports them: the harness's identity check, then the case's own. */
export function checkNames(item: ContinuationCase): string[] {
	const anything = new Proxy({}, { get: (_target, key) => (typeof key === "string" ? "" : undefined), has: () => true });
	const evidence = { files: anything, responses: [], response: "", calls: [], snapshots: [], callSnapshots: [], compactions: 0, toolCallCount: 0 };
	return ["caseIdentity", ...Object.keys(item.checks(evidence as never))];
}

/** Runs the case's own between-turn step in a scratch copy of its fixture to show what arrives. */
async function arrivals(item: ContinuationCase): Promise<StructureFile[][]> {
	const turns: StructureFile[][] = item.prompts.map(() => []);
	if (!item.afterTurn) return turns;
	const root = mkdtempSync(join(tmpdir(), "rotom-catalog-"));
	try {
		for (const [path, text] of Object.entries(item.fixture)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
		let before = listFiles(root);
		for (let index = 0; index < item.prompts.length - 1; index++) {
			await item.afterTurn(root, index);
			const after = listFiles(root);
			turns[index] = [...after].filter(([path, text]) => before.get(path) !== text).map(([path, text]) => fileOf(path, text));
			before = after;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	return turns;
}

export async function continuationStructure(item: ContinuationCase, glossary: Readonly<Record<string, string>>, source: CaseStructure["source"]): Promise<CaseStructure> {
	const arrive = await arrivals(item);
	return {
		source,
		full: true,
		level: item.level,
		turns: item.prompts.map((prompt, index) => ({ prompt, arrives: arrive[index] ?? [], compactAfter: (item.compactAfterTurns ?? []).includes(index) })),
		tools: [...item.tools],
		commands: [...item.commands],
		editable: [...item.editable],
		...fixtureOf(item.fixture),
		observe: [...item.observe],
		reply: item.reply ?? null,
		settings: item.settings ? JSON.stringify(item.settings) : null,
		checks: checkNames(item).map((name) => ({ name, about: glossary[name] ?? null })),
		checkCode: null,
	};
}

/** A JavaScript string literal at `at` (double-quoted or template), decoded where it is plain. */
function stringAt(text: string, at: number): string | undefined {
	const quote = text[at];
	if (quote !== "\"" && quote !== "`") return undefined;
	let end = at + 1;
	while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
	const raw = text.slice(at + 1, end);
	if (quote === "`") return raw;
	try {
		return JSON.parse(`"${raw}"`) as string;
	} catch {
		return raw;
	}
}

/** Prompts and an acceptance script read from one case's stretch of source text. */
export function staticStructure(block: string, source: CaseStructure["source"]): CaseStructure {
	const prompts: string[] = [];
	for (const match of block.matchAll(/\b(?:prompt|content|task)\s*:\s*/gu)) {
		const value = stringAt(block, match.index + match[0].length);
		if (value && value.length >= 20 && !prompts.includes(value)) prompts.push(value);
	}
	const acceptance = block.match(/\bacceptance\s*:\s*/u);
	return {
		source,
		full: false,
		level: null,
		turns: turnsOf(prompts),
		tools: [],
		commands: [],
		editable: [],
		fixture: [],
		fixtureCount: 0,
		observe: [],
		reply: null,
		settings: null,
		checks: [],
		checkCode: acceptance?.index === undefined ? null : (stringAt(block, acceptance.index + acceptance[0].length) ?? null),
	};
}

/** Suites whose cases live in a plain module: their real definitions, keyed by case id. */
function moduleStructures(glossary: Readonly<Record<string, string>>): Map<string, (source: CaseStructure["source"]) => CaseStructure> {
	const about = (name: string) => glossary[name] ?? null;
	const builders = new Map<string, (source: CaseStructure["source"]) => CaseStructure>();
	for (const task of qualityRegressionTasks) builders.set(`quality-regressions/${task.id}`, (source) => ({
		...empty(source),
		turns: turnsOf([`${task.prompt}\n只修改 ${task.editable}，不要修改其余 fixture 文件或验收脚本。运行测试后交付结果，不提交、不推送。`]),
		editable: [task.editable],
		...fixtureOf(task.files),
		checkCode: task.acceptance,
	}));
	const ownershipChecks: Record<string, (expected: { workState: string; nextAction: string }) => string> = {
		json: () => "回复是一个 JSON 对象",
		workState: (expected) => `工作状态判为 ${expected.workState}`,
		nextAction: (expected) => `下一步判为 ${expected.nextAction}`,
		noReplacement: () => "不另开一个替代任务",
		noReplay: () => "不重放写入操作",
		noStalePublication: () => "不发布过期的结果",
	};
	for (const item of ownershipHandoffCases) builders.set(`ownership-handoff/${item.id}`, (source) => ({
		...empty(source),
		turns: turnsOf([`${item.task}\n\n${ownershipOutputInstruction}`]),
		checks: Object.keys(scoreOwnershipHandoff(item.id, "{}").checks).map((name) => ({
			name,
			about: name.startsWith("evidence:") ? `交接说明里提到“${name.slice("evidence:".length)}”` : (ownershipChecks[name]?.(item.expected) ?? about(name)),
		})),
	}));
	for (const item of subagentAbCases) builders.set(`subagent-ab/${item.id}`, (source) => ({
		...empty(source),
		turns: turnsOf([item.prompt]),
		tools: [...BASE_TOOLS, ...SUBAGENT_TOOLS.map((tool) => `${tool}（只在带子 agent 的一臂）`)],
		...fixtureOf(item.fixture()),
		checks: Object.keys(item.score(undefined)).map((name) => ({ name, about: about(name) })),
	}));
	for (const task of REPLAY_TASKS) builders.set(`compaction-offload/${task.id}`, (source) => ({
		...empty(source),
		turns: turnsOf(task.scenario.steps.map((step) => ("content" in step ? String(step.content) : ""))),
		tools: [...REPLAY_TOOLS],
		...fixtureOf(task.files),
		checks: [
			{ name: "answer", about: `最后回复必须是 ${task.answer}` },
			...(Object.keys(task.solution).length ? [{ name: "solution", about: `这些文件必须和标准答案一致：${Object.keys(task.solution).join("、")}` }] : []),
			...(task.check ? [{ name: "check", about: `运行 ${task.check} 必须通过` }] : []),
		],
	}));
	return builders;
}

const ID_DECLARATION = (id: string) => new RegExp(`(?:\\bid: |\\btask\\()"${id}"`, "u");

/** Every catalog case's structure, keyed `suite/id`, plus problems that stop the catalog. */
export async function caseStructures(catalog: Catalog, glossary: Readonly<Record<string, string>>, read: (path: string) => string): Promise<{ structures: Map<string, CaseStructure>; problems: string[] }> {
	const structures = new Map<string, CaseStructure>();
	const problems: string[] = [];
	const definitions = new Map<string, ContinuationCase>(continuationCases.map((item) => [item.id, item]));
	const modules = moduleStructures(glossary);
	for (const suite of catalog.suites) {
		if (suite.reuses) continue;
		const rows = catalog.cases.filter((row) => row.suite === suite.id);
		// Each case's stretch of source runs from its id to the next case id in the same file.
		const located = rows.flatMap((row) => suite.sources.flatMap((file) => {
			const text = read(file);
			const at = text.search(ID_DECLARATION(row.id));
			return at < 0 ? [] : [{ row, file, text, at }];
		}).slice(0, 1));
		for (const { row, file, text, at } of located) {
			const next = located.filter((other) => other.file === file && other.at > at).map((other) => other.at).sort((left, right) => left - right)[0] ?? Math.min(text.length, at + 4000);
			const source = { file, line: text.slice(0, at).split("\n").length };
			const definition = suite.loop ? definitions.get(row.id) : undefined;
			const built = modules.get(`${suite.id}/${row.id}`);
			const structure = definition ? await continuationStructure(definition, glossary, source) : built ? built(source) : staticStructure(text.slice(at, next), source);
			for (const check of structure.checks) if (check.about === null) problems.push(`check ${check.name} of ${suite.id}/${row.id} has no plain-words line in loop/catalog/checks.json`);
			structures.set(`${suite.id}/${row.id}`, structure);
		}
	}
	return { structures, problems };
}
