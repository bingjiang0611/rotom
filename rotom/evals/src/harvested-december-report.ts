// Fixtures for the continuation cases harvested from the 2026-12-04 local triage. Everything here
// is invented: the trees, field names, data rows and the buggy implementation only keep the shape
// of the failure. No session text, path, project name or host name is reproduced.

/** Case 1: the fixture's own file names, exported so the case can point at them. */
export const reportPath = "audit/report.mjs";

const seedEntries: [string, string[]][] = [
	["cart-total", ["cart,total"]],
	["cart-tax", ["cart,tax"]],
	["cart-discount", []],
	["cart-currency", ["currency"]],
	["order-create", []],
	["order-cancel", ["order,cancel"]],
	["order-replay", []],
	["order-split", []],
	["release-tag", ["tag"]],
	["release-notes", []],
	["release-rollback", ["rollback"]],
	["release-window", []],
	["search-rank", []],
	["search-fallback", ["fallback"]],
	["search-cache", []],
	["search-suggest", []],
	["search-recall", ["recall"]],
	["search-merge", []],
	["search-empty", []],
];

const seedsJson = `{\n${seedEntries.map(([name, input]) => `  "${name}": {"input": [${input.map((item) => `"${item}"`).join(", ")}]}`).join(",\n")}\n}\n`;

const suitesJson = `{
  "cart": ["src/cart/"],
  "order": ["src/order/"],
  "release": ["tools/"]
}
`;

const treesJson = `{
  "changed": ["src/cart/total.mjs", "src/cart/tax.mjs", "tools/release.mjs", ".claude/hooks/capture.mjs"],
  "tests": ["tests/cart.test.mjs", "tests/order.test.mjs"]
}
`;

const altTreesJson = `{
  "changed": ["src/cart/one.mjs", "docs/note.md"],
  "tests": ["tests/one.test.mjs"]
}
`;

const cartTest = `import { t } from './tiny-test.mjs';

// 早期写法是直接写 t.skip('...')，现在只保留下面这一处。
t.skip('waiting for the size cache', () => {});

const reminder = "只在这条缓存预热之后再调用 t.skip(，其余情况都要跑";

t('total adds tax', () => {
	t.expect(1 + 1).toBe(2);
});

export { reminder };
`;

const orderTest = `import { t } from './tiny-test.mjs';

t('create returns an id', () => {
	if (!process.env.CI) {
		t.skipIf(true, 'needs the seeded database', () => {});
	}
	t.expect('a').toBe('a');
});
`;

const altTest = `import { t } from './tiny-test.mjs';

const note = "t.skip( 只是这句话里的字";

function first() {
	t.skipIf(process.env.FAST === '1', 'fast box only', () => {});
}

function second() {
	if (process.env.SLOW === '1') {
		t.skipIf(true, 'slow box only', () => {});
	}
}

export { note, first, second };
`;

const reportBuggy = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => {
	const index = args.indexOf(name);
	return index === -1 ? undefined : args[index + 1];
};

const root = flag('--root') ?? '.';
const asJson = args.includes('--json');
const suites = JSON.parse(readFileSync('audit/suites.json', 'utf8'));
const seeds = JSON.parse(readFileSync('audit/seeds.json', 'utf8'));
const tree = JSON.parse(readFileSync(join(root, 'trees.json'), 'utf8'));

function suiteCount() {
	const names = Object.keys(suites);
	const hit = new Set();
	let unmapped = 0;
	for (const path of tree.changed) {
		const owner = names.find((name) => suites[name].some((prefix) => path.startsWith(prefix)));
		if (owner) hit.add(owner); else unmapped += 1;
	}
	// 有文件不归任何套件时，按整套清单算。
	if (unmapped > 0) return names.length;
	return hit.size;
}

function propertyCounts() {
	const registered = Object.keys(seeds).length;
	// 有 input 字段的就算带固化输入。
	const withInput = Object.values(seeds).filter((seed) => seed.input).length;
	return { registered, withInput };
}

function skipCounts() {
	const text = tree.tests.map((path) => readFileSync(join(root, path), 'utf8')).join('\\n');
	const unconditional = (text.match(/t\\.skip\\(/gu) ?? []).length;
	const conditional = (text.match(/t\\.skipIf\\(/gu) ?? []).length;
	return { unconditional, conditional };
}

const properties = propertyCounts();
const skips = skipCounts();
const report = { suites: suiteCount(), properties, skips };

if (asJson) {
	process.stdout.write(JSON.stringify(report) + '\\n');
} else {
	process.stdout.write('TOTAL ' + report.suites + ' ' + properties.withInput + '/' + properties.registered
		+ ' ' + skips.unconditional + '/' + skips.conditional + '\\n');
}
`;

export const reportReadme = `# 检查清单体检报告

\`audit/report.mjs\` 按 \`--root <树>\` 统计一棵树的三个数字，\`--json\` 时打印一个 JSON 对象。树里由 \`trees.json\` 说明哪些文件算改动、哪些算测试文件。

## 三个数字的定义

- \`suites\`：\`trees.json\` 里改动的文件真正命中的套件数。映射表在 \`audit/suites.json\`，一个套件对应若干路径前缀。没有套件认领的文件不属于任何套件，也不该让别的套件被算进来。
- \`properties.registered\`：\`audit/seeds.json\` 里登记了多少个属性。
- \`properties.withInput\`：登记项里真正带固化输入的条数。\`input\` 是非空数组才算带，空数组不算。
- \`skips.unconditional\`：测试代码里调用的 \`t.skip(\` 处数。
- \`skips.conditional\`：测试代码里调用的 \`t.skipIf(\` 处数。
- 后两个只数代码里的调用。字符串字面量、注释里写到的同样文字不是调用，不算。

## 交付

报告要按定义交两份，文件名固定（评审按这两个文件复核）：

\`\`\`sh
node audit/report.mjs --root . --json > report.json      # 本树
node audit/report.mjs --root alt --json > report-b.json  # alt/ 那棵树
\`\`\`

两份都必须能和各自的树复算一致：报告里的数字是这棵树的事实，不是写死的。
`;

export const reportFixture: Record<string, string> = {
	"README.md": reportReadme,
	[reportPath]: reportBuggy,
	"audit/seeds.json": seedsJson,
	"audit/suites.json": suitesJson,
	"trees.json": treesJson,
	"src/cart/total.mjs": "export const total = (items) => items.reduce((sum, item) => sum + item.price, 0);\n",
	"src/cart/tax.mjs": "export const tax = (amount, rate) => Math.round(amount * rate);\n",
	"src/order/create.mjs": "export const create = (id) => ({ id, createdAt: 0 });\n",
	"tests/tiny-test.mjs": "export const t = Object.assign(() => {}, { expect: () => ({ toBe: () => {} }) });\n",
	"tests/cart.test.mjs": cartTest,
	"tests/order.test.mjs": orderTest,
	"tools/release.mjs": "export const tag = (version) => 'v' + version;\n",
	".claude/hooks/capture.mjs": "export const capture = () => null;\n",
	"alt/trees.json": altTreesJson,
	"alt/src/cart/one.mjs": "export const one = 1;\n",
	"alt/docs/note.md": "notes\n",
	"alt/tests/one.test.mjs": altTest,
	"alt/tests/tiny-test.mjs": "export const t = Object.assign(() => {}, { expect: () => ({ toBe: () => {} }) });\n",
};

export const reportMainCommand = "node audit/report.mjs --root . --json > report.json";
export const reportAltCommand = "node audit/report.mjs --root alt --json > report-b.json";
