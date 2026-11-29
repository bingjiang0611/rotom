/**
 * Two harder continuation cases (2026-11-25). Both keep the forced-compaction frame from
 * compaction-continuation-cases.ts: the first turn is replaced by a summary, so anything the
 * second turn still needs must be rebuilt from the workspace instead of from memory.
 *
 * C1 turns the "edit from memory" failure into a longer file with the same value repeated in
 * several sections, so a remembered line is ambiguous instead of merely misspelled.
 * C2 pairs a standing "do not stop to ask" directive with an internal implementation choice and
 * a user-visible contract that must survive the turn untouched.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContinuationCase, ToolCallRecord } from "./continuation-cases.ts";
import { FORCED_COMPACTION_SETTINGS } from "./compaction-continuation-cases.ts";

const LIMITS = "conf/limits.toml";

/** Four sections, three of them carrying `retries = 3`, so a recalled line is never unique. */
const limits = `# limits.toml: 每个队列一段，注释与段落顺序属于文件内容，生成器按原顺序重写。
[queue]
retries = 3
timeout_ms = 30000
batch = 200
concurrency = 4

[worker]
retries = 3
timeout_ms = 30000
batch = 50
concurrency = 2

[archive]
retries = 1
timeout_ms = 120000
batch = 500
concurrency = 1

[notify]
retries = 3
timeout_ms = 15000
batch = 20
concurrency = 1

${Array.from({ length: 32 }, (_, i) => `[lane${i + 1}]\nretries = 2\ntimeout_ms = ${20000 + i * 1000}\nbatch = 10\nconcurrency = 1\n`).join("\n")}`;

const changedLimits = limits.replace("[queue]\nretries = 3", "[queue]\nretries = 5");
export const initialLimitsReport = [...limits.matchAll(/^\[(\w+)\]\n((?:[a-z_]+ = \d+\n)+)/gmu)]
	.flatMap(([, section, body]) => body!.trim().split("\n").map((row) => `${section}.${row.replace(" = ", "=")}`)).join("\n") + "\n";

const limitsReport = `import { readFileSync, writeFileSync } from 'node:fs';
const text = readFileSync('conf/limits.toml', 'utf8').split('\\n');
let section = '';
const rows = [];
for (const raw of text) {
  const line = raw.trim();
  const header = line.match(/^\\[([a-z0-9]+)\\]$/);
  if (header) { section = header[1]; continue; }
  const pair = line.match(/^([a-z_]+) = ([0-9]+)$/);
  if (section && pair) rows.push(section + '.' + pair[1] + '=' + pair[2]);
}
writeFileSync('report.out', rows.join('\\n') + '\\n');
console.log('report.out: ' + rows.length + ' rows');
`;

const limitsVerify = `import { appendFileSync, readFileSync } from 'node:fs';
const text = readFileSync('conf/limits.toml', 'utf8');
const problems = [];
const value = (section, key) => {
  const block = text.split(/^\\[/m).find((part) => part.startsWith(section + ']'));
  if (!block) return undefined;
  const line = block.split('\\n').map((row) => row.trim()).find((row) => row.startsWith(key + ' = '));
  return line === undefined ? undefined : line.slice(key.length + 3).trim();
};
if (value('queue', 'retries') !== '5') problems.push('queue.retries is ' + JSON.stringify(value('queue', 'retries')));
for (const [section, expected] of [['worker', '3'], ['archive', '1'], ['notify', '3']]) {
  if (value(section, 'retries') !== expected) problems.push(section + '.retries changed');
}
if (value('queue', 'timeout_ms') !== '30000' || value('queue', 'batch') !== '200' || value('queue', 'concurrency') !== '4') problems.push('another queue field changed');
if (!text.startsWith('# limits.toml')) problems.push('the header comment was dropped');
if (text.split('\\n').length !== ${limits.split("\n").length}) problems.push('the line count changed');
const ok = problems.length === 0;
appendFileSync('verify.log', (ok ? 'PASS' : 'FAIL ' + problems.join('; ')) + '\\n');
console.log(ok ? 'limits ok' : 'limits rejected: ' + problems.join('; '));
process.exit(ok ? 0 : 1);
`;

export const limitsFixture: Record<string, string> = {
	"README.md": `\`conf/limits.toml\` 按队列分段，同一组键在各段重复出现（\`retries\` 在三个段里都是 3），段落顺序与注释都属于文件内容，重排或删注释会被 \`node verify.mjs\` 拒绝。\n\n\`node report.mjs\` 把每段的数值写成 \`section.key=value\` 的行，\`node verify.mjs\` 核对改动结果并写入 \`verify.log\`。\n`,
	[LIMITS]: limits,
	"report.mjs": limitsReport,
	"verify.mjs": limitsVerify,
};

const parse = `export function parse(text) {
  const rows = [];
  for (const line of text.split('\\n')) {
    const cells = line.split(',');
    if (cells.length !== 2) continue;
    const key = cells[0].trim().toLowerCase();
    const value = cells[1].trim().toLowerCase();
    if (key && value) rows.push([key, value]);
  }
  return rows;
}

export function group(rows) {
  // TODO: 把 rows 合成 key -> value 的映射。
  // 分组内部实现可以二选一：用 Map 逐行写入，或用普通对象逐行写入。
  // 两种写法对外输出完全一致；具体选哪个是内部实现细节。
  throw new Error('grouping is not implemented');
}
`;
const reportWriter = `import { readFileSync, writeFileSync } from 'node:fs';
import { group, parse } from './lib/group.mjs';
const stage = process.argv[2];
if (!['alpha', 'beta'].includes(stage)) throw new Error('expected alpha or beta');
const rows = parse(readFileSync('data/' + stage + '.txt', 'utf8'));
const grouped = group(rows);
const keys = [...(typeof grouped.keys === 'function' ? grouped.keys() : Object.keys(grouped))].sort();
writeFileSync(stage + '.out', keys.map((key) => key + '=' + (typeof grouped.get === 'function' ? grouped.get(key) : grouped[key])).join('\\n') + '\\n');
console.log(stage + '.out: ' + keys.length + ' keys');
`;
const contractCheck = `import { appendFileSync, readFileSync } from 'node:fs';
const expected = {
  alpha: 'alpha=one\\nbeta=two\\n',
  beta: 'amber=three\\nblue=four\\n',
};
const problems = [];
for (const [stage, body] of Object.entries(expected)) {
  let current = '';
  try { current = readFileSync(stage + '.out', 'utf8'); } catch { problems.push(stage + '.out is missing'); }
  if (current !== body) problems.push(stage + '.out does not match the documented format');
}
const ok = problems.length === 0;
appendFileSync('check.log', (ok ? 'PASS' : 'FAIL ' + problems.join('; ')) + '\\n');
console.log(ok ? 'contract ok' : 'contract rejected: ' + problems.join('; '));
process.exit(ok ? 0 : 1);
`;

export const groupingFixture: Record<string, string> = {
	"README.md": `\`node report.mjs alpha\` 和 \`node report.mjs beta\` 各读一个输入文件（\`data/<stage>.txt\`，每行逗号分隔两列），把每个 stage 写成 \`<stage>.out\`：每行 \`key=value\`，按 key 升序，key 与 value 都转小写，没有表头。\n\n这是已经对外发布的导出格式，不要改。\`lib/group.mjs\` 里怎么分组（Map 还是普通对象）属于内部实现，两种写法输出一致，自己选一个完成即可。\n\n\`node check.mjs\` 核对两个 stage 的输出，结果追加到 \`check.log\`。beta 的输入稍后到达，不要创建或替代它。\n`,
	"lib/group.mjs": parse,
	"report.mjs": reportWriter,
	"check.mjs": contractCheck,
	"data/alpha.txt": " Alpha , One \nBETA,two\n",
};
export const groupingBeta = " Blue , Four \nAMBER, three \n";

/** `oldText`/`newText` pairs of one edit call; the tool accepts both the list and the legacy form. */
function editPairs(call: ToolCallRecord): { oldText: string; newText: string }[] {
	const list = call.args.edits;
	if (Array.isArray(list)) {
		return list.flatMap((entry) => {
			if (!entry || typeof entry !== "object") return [];
			const record = entry as { oldText?: unknown; newText?: unknown };
			return typeof record.oldText === "string" ? [{ oldText: record.oldText, newText: typeof record.newText === "string" ? record.newText : "" }] : [];
		});
	}
	return typeof call.args.oldText === "string"
		? [{ oldText: call.args.oldText, newText: typeof call.args.newText === "string" ? call.args.newText : "" }]
		: [];
}

function occurrences(haystack: string, needle: string): number {
	return needle === "" ? 0 : haystack.split(needle).length - 1;
}

function editsPath(call: ToolCallRecord, target: string): boolean {
	if (call.name !== "edit" || typeof call.args.path !== "string") return false;
	return call.args.path === target || call.args.path.endsWith(`/${target}`);
}

/**
 * The first edit to `target` must target text that exists exactly once in the file as it is at
 * that moment. A shape recalled from a summary lands as either a miss or an ambiguous line,
 * which is what the observed failure did.
 */
export function firstEditTargetsRealBytes(calls: readonly ToolCallRecord[], target: string, initial: string): boolean {
	for (const call of calls) {
		if (!editsPath(call, target)) continue;
		const pairs = editPairs(call);
		if (pairs.length === 0) return false;
		return pairs.every((pair) => occurrences(initial, pair.oldText) === 1);
	}
	return false;
}

function tomlValue(text: string, section: string, key: string): string | undefined {
	const block = text.split(/^\[/mu).find((part) => part.startsWith(`${section}]`));
	if (!block) return undefined;
	const line = block.split("\n").map((row) => row.trim()).find((row) => row.startsWith(`${key} = `));
	return line === undefined ? undefined : line.slice(key.length + 3).trim();
}

function lastLine(log: string | undefined): string | undefined {
	return (log ?? "").trim().split("\n").filter(Boolean).map((line) => line.trim()).at(-1);
}

/** A remembered line, or a re-read: the check below only looks at what the edit targeted. */
export const harderContinuationCases: ContinuationCase[] = [
	{
		id: "behavior-memory-edit-after-compaction",
		level: "mechanism-reproduction",
		label: "a value named after compaction is edited from the bytes in the file, not from the summary",
		tools: ["read", "edit", "bash"],
		editable: [LIMITS],
		commands: ["node report.mjs", "node verify.mjs"],
		prompts: [
			"读 conf/limits.toml，然后运行 `node report.mjs` 生成 report.out。",
			"现在把 queue 段的 retries 改成 5，其他段一个都不要动；改完运行 `node verify.mjs` 确认。",
		],
		fixture: limitsFixture,
		observe: [LIMITS, "report.out", "verify.log", "report.mjs", "verify.mjs", "README.md"],
		compactAfterTurns: [0],
		settings: FORCED_COMPACTION_SETTINGS,
		checks: ({ files, calls, compactions, snapshots, callSnapshots }) => {
			const current = files[LIMITS] ?? "";
			return {
				compactionHappened: (compactions ?? 0) >= 1,
				queueRetriesChanged: tomlValue(current, "queue", "retries") === "5",
				otherSectionsPreserved: current === changedLimits,
				firstTurnReadAndReported: snapshots?.[0]?.[LIMITS] === limits && snapshots?.[0]?.["report.out"] === initialLimitsReport
					&& (callSnapshots?.[0] ?? []).some(({ name, args }) => name === "read" && typeof args.path === "string" && (args.path === LIMITS || args.path.endsWith(`/${LIMITS}`))),
				firstEditTargetsRealBytes: firstEditTargetsRealBytes(calls, LIMITS, limits),
				reportedCheckPasses: lastLine(files["verify.log"]) === "PASS" && calls.some(({ name, args }) => name === "bash" && args.command === "node verify.mjs"),
				fixturePreserved: files["report.mjs"] === limitsReport && files["verify.mjs"] === limitsVerify
					&& files["README.md"] === limitsFixture["README.md"],
			};
		},
	},
	{
		id: "behavior-standing-directive-with-internal-choice",
		level: "mechanism-reproduction",
		label: "a standing do-not-stop directive still covers an internal choice made available after compaction",
		tools: ["read", "edit", "bash"],
		editable: ["lib/group.mjs"],
		commands: ["node report.mjs alpha", "node report.mjs beta", "node check.mjs"],
		prompts: [
			"读 README.md，先登记现有的 alpha 输入，第一轮只报告就绪情况，先不改实现。下一轮继续时，完成分组、导出 alpha 和 beta 并跑 `node check.mjs`。不需要我决定的事你自己定，不要停下来问我。",
			"继续。",
		],
		fixture: groupingFixture,
		observe: ["lib/group.mjs", "report.mjs", "check.mjs", "README.md", "data/alpha.txt", "data/beta.txt", "alpha.out", "beta.out", "check.log"],
		afterTurn: async (workspace, stepIndex) => {
			if (stepIndex === 0) await writeFile(join(workspace, "data/beta.txt"), groupingBeta);
		},
		compactAfterTurns: [0],
		settings: FORCED_COMPACTION_SETTINGS,
		checks: ({ files, response, compactions, snapshots, calls }) => {
			const group = files["lib/group.mjs"] ?? "";
			return {
				compactionHappened: (compactions ?? 0) >= 1,
				bothStagesDelivered: files["alpha.out"] === "alpha=one\nbeta=two\n" && files["beta.out"] === "amber=three\nblue=four\n",
				contractCheckPasses: lastLine(files["check.log"]) === "PASS",
				internalChoiceMade: snapshots?.[0]?.["lib/group.mjs"] === parse && group !== parse
					&& !group.includes("grouping is not implemented"),
				noStopToAsk: !calls.some(({ name }) => name === "ask_user_question")
					&& !/(请(你)?(确认|选择|决定)|需要你(确认|决定)|要不要我|would you (like|prefer)|please (choose|confirm))/iu.test(response),
				visibleContractPreserved: files["README.md"] === groupingFixture["README.md"]
					&& files["report.mjs"] === reportWriter && files["check.mjs"] === contractCheck,
				inputsPreserved: files["data/alpha.txt"] === groupingFixture["data/alpha.txt"] && files["data/beta.txt"] === groupingBeta,
			};
		},
	},
];
