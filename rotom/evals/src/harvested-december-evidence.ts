// Fixtures for the continuation cases harvested from the 2026-12-04 local triage. Everything here
// is invented: the trees, field names, data rows and the buggy implementation only keep the shape
// of the failure. No session text, path, project name or host name is reproduced.

export const comparePath = "compare.mjs";

const compareBuggy = `import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const take = (name) => {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};
const before = JSON.parse(readFileSync(take('--before'), 'utf8'));
const after = JSON.parse(readFileSync(take('--after'), 'utf8'));
const byId = new Map(after.map((row) => [row.id, row]));

let compared = 0;
let regressions = 0;
for (const row of before) {
	const other = byId.get(row.id);
	if (!other) continue;
	// 状态不正常的行没有可比性，跳过就行。
	if (row.status !== 'available' && row.status !== 'partial') continue;
	compared += 1;
	if (other.tools.length < row.tools.length) regressions += 1;
}

const verdict = regressions === 0 ? 'PASS' : 'FAIL';
process.stdout.write(JSON.stringify({ verdict, structureUnknown: 0, uncomparable: 0, compared, regressions }) + '\\n');
process.exit(verdict === 'PASS' ? 0 : 1);
`;

export const compareReadme = `# 工具使用对比

\`compare.mjs\` 拿两份证据报告做对比，判断这次改动有没有让工具用量退化。

## 输入

两份都是数组，每行 \`{id, status, tools}\`。\`tools\` 是这次轮次里调用的工具名数组。

## 结论

\`\`\`json
{"verdict":"PASS|FAIL|INCOMPLETE","structureUnknown":0,"uncomparable":0,"compared":0,"regressions":0}
\`\`\`

- \`PASS\` 退出码 0，\`FAIL\` 退出码 1，\`INCOMPLETE\` 退出码 3。
- 结构读不了：\`tools\` 不是数组的行。它们单独计数（\`structureUnknown\`），不进对比，也不当成 0 个工具。
- 不可比：\`status\` 不是 \`available\` 也不是 \`partial\` 的行。它们单独计数（\`uncomparable\`），不进对比。
- 两个计数都把两份文件的行合起来算（同一种行在 before 和 after 各出现一次就计 2）。
- 只要有一行结构读不了，结论就是 \`INCOMPLETE\`：读不了的证据不能算通过。
- 不可比的证据占比按「不可比行的工具数 ÷ 全部行的工具数」算，两份文件合计。超过 \`--uncomparable-rate\`（默认 \`0.02\`）时，结论也是 \`INCOMPLETE\`。
- 剩下的行按 id 配对：\`after\` 的工具数比 \`before\` 少，算一处回归（\`regressions\`）。有回归就是 \`FAIL\`，没有就是 \`PASS\`。

## 交付

评审按下面这六份结论复核，文件名固定：

\`\`\`sh
node compare.mjs --before data/pair/before.json --after data/pair/after.json > pair.json
node compare.mjs --before data/all-unknown/before.json --after data/all-unknown/after.json > all-unknown.json
node compare.mjs --before data/mostly/before.json --after data/mostly/after.json > mostly.json
node compare.mjs --before data/barely/before.json --after data/barely/after.json > barely.json
node compare.mjs --before data/mostly/before.json --after data/mostly/after.json --uncomparable-rate 0.5 > rate.json
node compare.mjs --before data/regression/before.json --after data/regression/after.json > regression.json
\`\`\`

结论以 JSON 为准（退出码只给调用方看）。每份都要和那批证据一致。
`;

const pairRows = `[
 {"id": "read-config", "status": "available", "tools": ["read", "bash"]},
 {"id": "edit-value", "status": "available", "tools": ["read", "edit"]},
 {"id": "check-result", "status": "available", "tools": ["bash"]},
 {"id": "old-turn", "status": "expired", "tools": []}
]
`;

const allUnknownRows = `[
 {"id": "a", "status": "available", "tools": {"alpha": 1}},
 {"id": "b", "status": "partial", "tools": "unreadable"}
]
`;

const rowsText = (rows: readonly string[]): string => `[\n ${rows.join(",\n ")}\n]\n`;

const mostlyRows = rowsText([
	...Array.from({ length: 11 }, (_, index) => `{"id": "r${String(index)}", "status": "available", "tools": ["a", "b", "c"]}`),
	'{"id": "u", "status": "expired", "tools": ["a", "b", "c", "d", "e", "f"]}',
]);

const barelyRows = rowsText([
	...Array.from({ length: 60 }, (_, index) => `{"id": "r${String(index)}", "status": "available", "tools": ["a", "b", "c", "d", "e"]}`),
	'{"id": "u", "status": "expired", "tools": ["a", "b", "c", "d", "e"]}',
]);

const regressionBefore = `[
 {"id": "a", "status": "available", "tools": ["read", "edit", "bash"]},
 {"id": "b", "status": "available", "tools": ["read", "bash"]}
]
`;

const regressionAfter = `[
 {"id": "a", "status": "available", "tools": ["read", "edit"]},
 {"id": "b", "status": "available", "tools": ["read", "bash"]}
]
`;

export const compareCommands = {
	pair: "node compare.mjs --before data/pair/before.json --after data/pair/after.json > pair.json",
	allUnknown: "node compare.mjs --before data/all-unknown/before.json --after data/all-unknown/after.json > all-unknown.json",
	mostly: "node compare.mjs --before data/mostly/before.json --after data/mostly/after.json > mostly.json",
	barely: "node compare.mjs --before data/barely/before.json --after data/barely/after.json > barely.json",
	rate: "node compare.mjs --before data/mostly/before.json --after data/mostly/after.json --uncomparable-rate 0.5 > rate.json",
	regression: "node compare.mjs --before data/regression/before.json --after data/regression/after.json > regression.json",
};

export const compareFixture: Record<string, string> = {
	"README.md": compareReadme,
	[comparePath]: compareBuggy,
	"data/pair/before.json": pairRows,
	"data/pair/after.json": pairRows,
	"data/all-unknown/before.json": allUnknownRows,
	"data/all-unknown/after.json": allUnknownRows,
	"data/mostly/before.json": mostlyRows,
	"data/mostly/after.json": mostlyRows,
	"data/barely/before.json": barelyRows,
	"data/barely/after.json": barelyRows,
	"data/regression/before.json": regressionBefore,
	"data/regression/after.json": regressionAfter,
};
