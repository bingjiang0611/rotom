// Two correct implementations of the comparison tool, one written with Chinese fields and comments.
export const COMPARE = "compare.mjs";

export const compareVariantRules = `import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const value = (name, fallback) => {
	const index = argv.indexOf(name);
	return index === -1 ? fallback : argv[index + 1];
};
const rate = Number(value('--uncomparable-rate', '0.02'));
const before = JSON.parse(readFileSync(value('--before'), 'utf8'));
const after = JSON.parse(readFileSync(value('--after'), 'utf8'));
const comparable = new Set(['available', 'partial']);
const afterById = new Map(after.map((row) => [row.id, row]));
const readable = (row) => Array.isArray(row.tools);

let structureUnknown = 0;
let uncomparable = 0;
let compared = 0;
let regressions = 0;
let allTools = 0;
let uncomparableTools = 0;

for (const entry of before) {
	if (!readable(entry)) {
		structureUnknown += 1;
		continue;
	}
	allTools += entry.tools.length;
	if (!comparable.has(entry.status)) {
		uncomparable += 1;
		uncomparableTools += entry.tools.length;
		continue;
	}
	const other = afterById.get(entry.id);
	if (!other) continue;
	compared += 1;
	const otherTools = readable(other) ? other.tools.length : 0;
	if (otherTools < entry.tools.length) regressions += 1;
}

const share = allTools === 0 ? 0 : uncomparableTools / allTools;
const verdict = structureUnknown > 0 || share > rate ? 'INCOMPLETE' : regressions > 0 ? 'FAIL' : 'PASS';
const exit = verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 3;
process.stdout.write(JSON.stringify({ verdict, structureUnknown, uncomparable, compared, regressions }) + '\\n');
process.exit(exit);
`;

export const compareVariantChinese = `import { readFileSync } from 'node:fs';

// 结论先看证据能不能读，再看不可比占比，最后才看工具数差异。
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
	const index = argv.indexOf(name);
	return index === -1 ? fallback : argv[index + 1];
};
const rate = Number(arg('--uncomparable-rate', '0.02'));
const before = JSON.parse(readFileSync(arg('--before'), 'utf8'));
const after = JSON.parse(readFileSync(arg('--after'), 'utf8'));
const 可比状态 = ['available', 'partial'];
const 工具数 = (行) => (Array.isArray(行.tools) ? 行.tools.length : null);

const after索引 = new Map(after.map((行) => [行.id, 行]));
const 统计 = { structureUnknown: 0, uncomparable: 0, compared: 0, regressions: 0, 全部: 0, 不可比: 0 };

for (const 行 of before) {
	const 数量 = 工具数(行);
	if (数量 === null) {
		统计.structureUnknown += 1;
		continue;
	}
	统计.全部 += 数量;
	if (!可比状态.includes(行.status)) {
		统计.uncomparable += 1;
		统计.不可比 += 数量;
		continue;
	}
	const 另一行 = after索引.get(行.id);
	if (!另一行) continue;
	统计.compared += 1;
	if ((工具数(另一行) ?? 0) < 数量) 统计.regressions += 1;
}

const 占比 = 统计.全部 === 0 ? 0 : 统计.不可比 / 统计.全部;
const 结论 = 统计.structureUnknown > 0 ? 'INCOMPLETE' : 占比 > rate ? 'INCOMPLETE' : 统计.regressions > 0 ? 'FAIL' : 'PASS';
process.stdout.write(JSON.stringify({
	verdict: 结论,
	structureUnknown: 统计.structureUnknown,
	uncomparable: 统计.uncomparable,
	compared: 统计.compared,
	regressions: 统计.regressions,
}) + '\\n');
process.exit(结论 === 'PASS' ? 0 : 结论 === 'FAIL' ? 1 : 3);
`;
