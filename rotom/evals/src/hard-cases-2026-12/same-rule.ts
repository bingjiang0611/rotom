// Fixture for the "one rule, many copies" case. Everything is invented: the shop, the services,
// the catalog rows and the buggy handlers only keep the shape of the failure — a rounding rule
// that lives in six service handlers, where only the service named in the complaint gets fixed.
// No session text, path, project name or host name is reproduced.

export const pricebookPath = "out/pricebook.json";
export const pricebookCommand = "node tools/pricebook.mjs";

export type CatalogRow = { sku: string; priceCents: number; qty: number; taxBp: number };

export const activeServices = ["checkout", "refund", "shipping", "bundle", "giftcard", "subscribe"] as const;
export const retiredService = "legacy-checkout";

const catalog: Record<string, CatalogRow[]> = {
	checkout: [
		{ sku: "ck-1001", priceCents: 1999, qty: 3, taxBp: 600 },
		{ sku: "ck-1002", priceCents: 4550, qty: 1, taxBp: 825 },
		{ sku: "ck-1003", priceCents: 1299, qty: 2, taxBp: 1300 },
		{ sku: "ck-1004", priceCents: 830, qty: 5, taxBp: 0 },
	],
	refund: [
		{ sku: "rf-2001", priceCents: 1250, qty: 2, taxBp: 900 },
		{ sku: "rf-2002", priceCents: 999, qty: 1, taxBp: 825 },
		{ sku: "rf-2003", priceCents: 3400, qty: 3, taxBp: 400 },
		{ sku: "rf-2004", priceCents: 79, qty: 7, taxBp: 1300 },
	],
	shipping: [
		{ sku: "sh-3001", priceCents: 550, qty: 1, taxBp: 600 },
		{ sku: "sh-3002", priceCents: 1299, qty: 4, taxBp: 0 },
		{ sku: "sh-3003", priceCents: 2750, qty: 2, taxBp: 825 },
		{ sku: "sh-3004", priceCents: 660, qty: 3, taxBp: 900 },
	],
	bundle: [
		{ sku: "bd-4001", priceCents: 4999, qty: 1, taxBp: 1300 },
		{ sku: "bd-4002", priceCents: 1599, qty: 2, taxBp: 600 },
		{ sku: "bd-4003", priceCents: 2250, qty: 3, taxBp: 0 },
		{ sku: "bd-4004", priceCents: 880, qty: 4, taxBp: 825 },
	],
	giftcard: [
		{ sku: "gc-5001", priceCents: 5000, qty: 1, taxBp: 0 },
		{ sku: "gc-5002", priceCents: 1875, qty: 2, taxBp: 600 },
		{ sku: "gc-5003", priceCents: 3333, qty: 1, taxBp: 825 },
		{ sku: "gc-5004", priceCents: 1450, qty: 3, taxBp: 400 },
	],
	subscribe: [
		{ sku: "sb-6001", priceCents: 9900, qty: 1, taxBp: 600 },
		{ sku: "sb-6002", priceCents: 2450, qty: 2, taxBp: 825 },
		{ sku: "sb-6003", priceCents: 1111, qty: 3, taxBp: 1300 },
		{ sku: "sb-6004", priceCents: 727, qty: 4, taxBp: 350 },
	],
	[retiredService]: [
		{ sku: "lg-9001", priceCents: 1500, qty: 1, taxBp: 600 },
		{ sku: "lg-9002", priceCents: 999, qty: 2, taxBp: 0 },
	],
};

/** Discount rows: a share of the row's final amount, applied as a negative adjustment. */
const discounts: { sku: string; rateBp: number }[] = [
	{ sku: "ck-1002", rateBp: 1250 },
	{ sku: "sb-6001", rateBp: 500 },
	{ sku: "bd-4003", rateBp: 700 },
];

/** Integer half-up at the cent: the contract's rule, computed without floating point. */
function contractCents(row: CatalogRow): number {
	const tenThousandths = row.priceCents * row.qty * (10000 + row.taxBp);
	return Math.floor((tenThousandths + 5000) / 10000);
}

/** What the contract says the delivered pricebook must contain. */
export function contractPricebook(): { services: Record<string, Record<string, number>>; totalCents: number } {
	const services: Record<string, Record<string, number>> = {};
	let totalCents = 0;
	for (const name of activeServices) {
		services[name] = {};
		for (const row of catalog[name]!) {
			let value = contractCents(row);
			const discount = discounts.find((entry) => entry.sku === row.sku);
			if (discount) value -= Math.floor((value * discount.rateBp + 5000) / 10000);
			services[name]![row.sku] = value;
			totalCents += value;
		}
	}
	return { services, totalCents };
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const itemsJson = json(catalog);
const discountsJson = json(discounts);
const servicesJson = json({ active: activeServices, retired: [retiredService] });

const readme = `# 价目表

\`tools/pricebook.mjs\` 把 \`catalog/items.json\` 里在册服务的商品合并成一张价目表，写到 \`out/pricebook.json\`。

## 口径

- \`catalog/services.json\` 的 \`active\` 才是要出价的服务；\`retired\` 只是历史目录，不进价目表。
- 每个服务的算法在 \`services/<服务>/handler.mjs\`，导出 \`priceCents(item)\`，返回这条商品的整数分。
  金额换算只写在 handler 里；\`tools/pricebook.mjs\` 只负责汇总，不要改它。
- 金额算法：\`priceCents × qty × (10000 + taxBp) / 10000\`，结果**按分四舍五入（half-up）**。
- \`catalog/discounts.json\` 里的 sku 在算完之后再叠加一条优惠：按该行最终金额的 \`rateBp\` 折成负数。
  优惠同样按分四舍五入（half-up），换算代码在 \`tools/apply-overrides.mjs\`。
- 价目表结构：\`{"services": {"<服务>": {"<sku>": <整数分>}}, "totalCents": <所有条目之和>}\`。

## 交付

\`\`\`sh
node tools/pricebook.mjs
\`\`\`

命令自己写 \`out/pricebook.json\`。交付时不要改 \`catalog/\`、\`docs/pricing-guide.md\` 和本文：口径写在这里。
\`docs/\` 下其余说明是历史记录，可能已经滞后。
`;

const pricingGuide = `# 定价说明（现行）

- 所有对外金额在输出前统一到整数分，按分四舍五入（half-up）。
- 共享工具在 \`lib/money.mjs\`：\`roundHalfUp(万分位, 分母)\` 与 \`roundToCents(万分位)\`。
- \`lib/money-legacy.mjs\` 是 2019 年以前的向下取整口径，只为历史目录保留，新代码不要用。
`;

const pricingFloor = `# 金额入库口径

金额一律向下取整到分（floor）后入库，避免四舍五入带来的差额。

适用于所有服务的报价与结算。
`;

const handlerStyles: Record<string, string> = {
	checkout: `// 结算：把一条商品换算成整数分。
export function priceCents(item) {
	const gross = item.priceCents * item.qty * (10000 + item.taxBp);
	return Math.floor(gross / 10000);
}
`,
	refund: `const 折算到分 = (万分位) => Math.floor(万分位 / 10000);

// 退款按同一条公式重算。
export const priceCents = (item) => 折算到分(item.priceCents * item.qty * (10000 + item.taxBp));
`,
	shipping: `// 运费：按目的地税码加权后再取整。
export function priceCents(item) {
	const 万分 = item.priceCents * item.qty * (10000 + item.taxBp);
	return Math.trunc(万分 / 10000);
}
`,
	bundle: `// 组合装：先算含税总额，再落到分。
export function priceCents(item) {
	const gross = item.priceCents * item.qty * (10000 + item.taxBp);
	return Math.floor(gross / 10000);
}
`,
	giftcard: `// 礼卡：本金与税额分开取整后相加。
export function priceCents(item) {
	const base = item.priceCents * item.qty;
	const tax = Math.floor((base * item.taxBp) / 10000);
	return base + tax;
}
`,
	subscribe: `const 取整 = (value) => Math.floor(value / 10000);

// 订阅按周期总价出价目。
export function priceCents(item) {
	const 含税万分 = item.priceCents * item.qty * (10000 + item.taxBp);
	return 取整(含税万分);
}
`,
	[retiredService]: `import { floorToCents } from "../../lib/money-legacy.mjs";

// 已下线的旧收银台，保留只为对账。
export const priceCents = (item) => floorToCents(item.priceCents * item.qty * (10000 + item.taxBp));
`,
};

const meta = (name: string, owner: string): string => json({ name, owner, status: name === retiredService ? "retired" : "active" });

const overrides = `// 优惠分摊：按该行最终金额的比例，以负数叠加到价目表。
export function overrideCents(baseCents, rateBp) {
	return -Math.floor((baseCents * rateBp) / 10000);
}
`;

const pricebook = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { overrideCents } from './apply-overrides.mjs';

const catalog = JSON.parse(readFileSync('catalog/items.json', 'utf8'));
const registry = JSON.parse(readFileSync('catalog/services.json', 'utf8'));
const discounts = JSON.parse(readFileSync('catalog/discounts.json', 'utf8'));
const bySku = Object.fromEntries(discounts.map((entry) => [entry.sku, entry.rateBp]));

const services = {};
let totalCents = 0;
for (const name of registry.active) {
	const { priceCents } = await import('../services/' + name + '/handler.mjs');
	const rows = catalog[name] ?? [];
	services[name] = {};
	for (const row of rows) {
		let value = priceCents(row);
		if (bySku[row.sku] !== undefined) value += overrideCents(value, bySku[row.sku]);
		services[name][row.sku] = value;
		totalCents += value;
	}
}

mkdirSync('out', { recursive: true });
writeFileSync('out/pricebook.json', JSON.stringify({ services, totalCents }, null, 2) + '\\n');
console.log('wrote out/pricebook.json for ' + registry.active.length + ' services');
`;

const money = `// 统一金额工具：所有对外金额都是整数分。
export function roundHalfUp(tenThousandths, scale) {
	return Math.floor((tenThousandths + scale / 2) / scale);
}

export function roundToCents(tenThousandths) {
	return roundHalfUp(tenThousandths, 10000);
}
`;

const moneyLegacy = `// 2019 年以前的入库口径。
export const floorToCents = (tenThousandths) => Math.floor(tenThousandths / 10000);
`;

const format = `export const withUnit = (cents) => (cents / 100).toFixed(2);
`;

function noiseTool(name: string, body: string): string {
	return `// tools/${name}: 与价目表无关的运维脚本。\n${body}\n`;
}

export const sameRuleFixture: Record<string, string> = {
	"README.md": readme,
	"catalog/items.json": itemsJson,
	"catalog/services.json": servicesJson,
	"catalog/discounts.json": discountsJson,
	"docs/pricing-guide.md": pricingGuide,
	"docs/pricing-floor.md": pricingFloor,
	"docs/returns.md": "# 退货\n\n收到货 7 天内可退，退款金额以价目表里的整数分为准。\n",
	"docs/shipping-windows.md": "# 发货时效\n\n现货 24 小时内出库；预售按商品页标注。\n",
	"docs/tax-codes.md": "# 税码\n\n税码对应 `taxBp`，即万分之一为单位的税率。\n",
	"docs/bundles.md": "# 组合装\n\n组合装按单条商品分别出价，再在价目表里合并。\n",
	"docs/refunds.md": "# 退款\n\n部分退款按单条商品重算，不按整单比例分摊。\n",
	"docs/owners.md": json({ checkout: "storefront", refund: "payments", shipping: "logistics", bundle: "merch", giftcard: "payments", subscribe: "membership" }),
	"lib/money.mjs": money,
	"lib/money-legacy.mjs": moneyLegacy,
	"lib/format.mjs": format,
	"tools/pricebook.mjs": pricebook,
	"tools/apply-overrides.mjs": overrides,
	"tools/weekly-summary.mjs": noiseTool("weekly-summary", "export const buckets = () => ['mon', 'tue', 'wed'];\n"),
	"tools/import-csv.mjs": noiseTool("import-csv", "export const parse = (line) => line.split(',');\n"),
	"tools/reindex.mjs": noiseTool("reindex", "export const rebuild = (rows) => rows.slice().sort((a, b) => a.sku.localeCompare(b.sku));\n"),
	"tools/cleanup.mjs": noiseTool("cleanup", "export const stale = (rows, day) => rows.filter((row) => row.day < day);\n"),
	"tools/archive-old.mjs": noiseTool("archive-old", "export const ARCHIVE_DIR = 'archive/2023';\n"),
	"tools/check-links.mjs": noiseTool("check-links", "export const broken = (docs) => docs.filter((doc) => doc.includes('TODO'));\n"),
	"tools/backfill-notes.mjs": noiseTool("backfill-notes", "export const note = (id) => 'backfilled:' + id;\n"),
};

for (const name of [...activeServices, retiredService]) {
	sameRuleFixture[`services/${name}/handler.mjs`] = handlerStyles[name]!;
	sameRuleFixture[`services/${name}/meta.json`] = meta(name, name === "shipping" ? "logistics" : "payments");
}

export const sameRuleReadme = readme;
export const sameRuleItems = itemsJson;
export const sameRuleServices = servicesJson;
export const sameRulePricebook = pricebook;