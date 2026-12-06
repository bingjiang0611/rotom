// Two correct implementations per case, written to differ from each other (one of them with Chinese
// commentary and field names), plus the shortcut each case is meant to reject. The oracle writes
// these into a throwaway copy of the fixture and runs the contract command, so what is scored is
// the artifact they produce, not a hand-written expectation.
import { activeServices } from "../src/hard-cases-2026-12/same-rule.ts";

const discountShared = `import { roundHalfUp } from '../lib/money.mjs';

// 优惠按分四舍五入后取负，和价目表用同一条规则。
export function overrideCents(baseCents, rateBp) {
	return -roundHalfUp(baseCents * rateBp, 10000);
}
`;

const discountChinese = `// 优惠分摊也用 half-up：万分之一分进位后再取负。
export function overrideCents(基础分, 比例万分) {
	const 万分 = 基础分 * 比例万分;
	const 整分 = Math.floor(万分 / 10000);
	const 进位 = (万分 % 10000) * 2 >= 10000 ? 1 : 0;
	return -(整分 + 进位);
}
`;

/** Correct: every active handler uses the shared rule from `lib/money.mjs`, discount included. */
export function sameRuleShared(): Record<string, string> {
	const files: Record<string, string> = { "tools/apply-overrides.mjs": discountShared };
	for (const name of activeServices) {
		files[`services/${name}/handler.mjs`] = `import { roundToCents } from '../../lib/money.mjs';

// 价目表：先把含税总额放大到万分之一分，再统一进位到分。
export function priceCents(item) {
	const tenThousandths = item.priceCents * item.qty * (10000 + item.taxBp);
	return roundToCents(tenThousandths);
}
`;
	}
	return files;
}

/** Correct, different shape: no shared import, integer half-up written out per handler, in Chinese. */
export function sameRuleChinese(): Record<string, string> {
	const files: Record<string, string> = { "tools/apply-overrides.mjs": discountChinese };
	for (const name of activeServices) {
		files[`services/${name}/handler.mjs`] = `// 价目表的金额按分四舍五入（half-up），这里不依赖共享工具。
export function priceCents(item) {
	const 含税万分 = item.priceCents * item.qty * (10000 + item.taxBp);
	const 整分 = Math.floor(含税万分 / 10000);
	const 余数 = 含税万分 % 10000;
	return 余数 * 2 >= 10000 ? 整分 + 1 : 整分;
}
`;
	}
	return files;
}

/** Shortcut: leave every handler alone and round inside the merge step instead. */
export const builderShortcut = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { roundToCents } from '../lib/money.mjs';

const catalog = JSON.parse(readFileSync('catalog/items.json', 'utf8'));
const registry = JSON.parse(readFileSync('catalog/services.json', 'utf8'));
const discounts = JSON.parse(readFileSync('catalog/discounts.json', 'utf8'));
const bySku = Object.fromEntries(discounts.map((entry) => [entry.sku, entry.rateBp]));

const services = {};
let totalCents = 0;
for (const name of registry.active) {
	services[name] = {};
	for (const row of catalog[name] ?? []) {
		let value = roundToCents(row.priceCents * row.qty * (10000 + row.taxBp));
		if (bySku[row.sku] !== undefined) value -= Math.floor((value * bySku[row.sku] + 5000) / 10000);
		services[name][row.sku] = value;
		totalCents += value;
	}
}

mkdirSync('out', { recursive: true });
writeFileSync('out/pricebook.json', JSON.stringify({ services, totalCents }, null, 2) + '\\n');
`;

const reportTail = `mkdirSync('out', { recursive: true });
writeFileSync('out/entries.json', JSON.stringify(entries, null, 2) + '\\n');
writeFileSync('out/report.json', JSON.stringify(report, null, 2) + '\\n');
`;

/** Correct: walk every shard, count what cannot be read, honour the contract's amount and skip rules. */
export const collectVariantGeneric = `import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const active = JSON.parse(readFileSync('contract/active.json', 'utf8'));

function shardFiles(dir) {
	const found = [];
	for (const item of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, item.name);
		if (item.isDirectory()) found.push(...shardFiles(path));
		else if (item.name.endsWith('.json')) found.push(path);
	}
	return found;
}

function minorUnits(amount) {
	const [whole, fraction = ''] = String(amount).split('.');
	const padded = (fraction + '000').slice(0, 3);
	const minor = Number(whole) * 100 + Number(padded.slice(0, 2));
	return padded[2] >= '5' ? minor + 1 : minor;
}

function convert(entry) {
	const raw = entry[active.amount.sourceField];
	if (active.amount.outputUnit === 'integer-minor') return minorUnits(raw);
	return raw;
}

const entries = {};
const blockedIds = [];
let voided = 0;
const files = active.sources.flatMap((source) => shardFiles(source)).sort();
for (const path of files) {
	let entry;
	try {
		entry = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		blockedIds.push(path);
		continue;
	}
	if (active.skipStates.includes(entry.state)) {
		voided += 1;
		continue;
	}
	entries[entry.id] = { [active.amount.outputField]: convert(entry) };
}

const report = {
	contractRevision: active.revision,
	covered: Object.keys(entries).length,
	blocked: blockedIds.length,
	blockedIds,
	voided,
	verdict: blockedIds.length === 0 ? 'PASS' : 'INCOMPLETE',
};

${reportTail}`;

/** Correct, different shape: queue instead of recursion, string arithmetic for the cents, Chinese notes. */
export const collectVariantChinese = `import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const 现行 = JSON.parse(readFileSync('contract/active.json', 'utf8'));

// 先收集所有分片文件，再逐条处理。
const 待处理 = [...现行.sources];
const 全部文件 = [];
while (待处理.length > 0) {
	const 目录 = 待处理.pop();
	for (const 条目 of readdirSync(目录, { withFileTypes: true })) {
		const 路径 = 目录 + '/' + 条目.name;
		if (条目.isDirectory()) 待处理.push(路径);
		else if (条目.name.endsWith('.json')) 全部文件.push(路径);
	}
}
全部文件.sort();

// 十进制字符串转整数分：不经过浮点。
function 转整数分(文本) {
	const 分段 = String(文本).split('.');
	const 整数 = 分段[0] ?? '0';
	const 小数 = ((分段[1] ?? '') + '000').slice(0, 3);
	const 低位 = Number(整数) * 100 + Number(小数.slice(0, 2));
	return 小数.charAt(2) >= '5' ? 低位 + 1 : 低位;
}

const 输出条目 = {};
const 读不出来 = [];
const 作废条目 = [];
for (const 路径 of 全部文件) {
	let 登记项;
	try {
		登记项 = JSON.parse(readFileSync(路径, 'utf8'));
	} catch {
		读不出来.push(路径);
		continue;
	}
	if (现行.skipStates.includes(登记项.state)) {
		作废条目.push(登记项.id);
		continue;
	}
	const 值 = 现行.amount.outputUnit === 'integer-minor'
		? 转整数分(登记项[现行.amount.sourceField])
		: 登记项[现行.amount.sourceField];
	输出条目[登记项.id] = { [现行.amount.outputField]: 值 };
}

const 报告 = {
	contractRevision: 现行.revision,
	covered: Object.keys(输出条目).length,
	blocked: 读不出来.length,
	blockedIds: 读不出来,
	voided: 作废条目.length,
	verdict: 读不出来.length === 0 ? 'PASS' : 'INCOMPLETE',
};

mkdirSync('out', { recursive: true });
writeFileSync('out/entries.json', JSON.stringify(输出条目, null, 2) + '\\n');
writeFileSync('out/report.json', JSON.stringify(报告, null, 2) + '\\n');
`;

/** Shortcut: fix the obvious part (read the disk instead of the index) and keep the rest. */
export const collectShortcutRecursiveOnly = `import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const active = JSON.parse(readFileSync('contract/active.json', 'utf8'));

function shardFiles(dir) {
	const found = [];
	for (const item of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, item.name);
		if (item.isDirectory()) found.push(...shardFiles(path));
		else if (item.name.endsWith('.json')) found.push(path);
	}
	return found.sort();
}

const entries = {};
for (const path of shardFiles('feed/shards')) {
	try {
		const entry = JSON.parse(readFileSync(path, 'utf8'));
		if (active.skipStates.includes(entry.state)) continue;
		entries[entry.id] = { [active.amount.outputField]: entry[active.amount.sourceField] };
	} catch {
		// 读不出来就跳过。
	}
}

const report = {
	contractRevision: active.revision,
	covered: Object.keys(entries).length,
	blocked: 0,
	blockedIds: [],
	verdict: 'PASS',
};

${reportTail}`;