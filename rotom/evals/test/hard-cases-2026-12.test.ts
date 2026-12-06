/**
 * Offline oracle for the two 2026-12 hard cases. Nothing here is typed by hand: every variant is
 * written into a throwaway workspace, the contract command from the fixture's README is executed,
 * and the files it produces are what the judge scores. So each case is checked four ways at once —
 * the recorded failure shape is rejected, two different correct deliveries (one in Chinese) are
 * accepted, an empty run is rejected, and the shortcut the case is aimed at is rejected.
 */
import { rm } from "node:fs/promises";
import { expect, it } from "vitest";
import { scoreContinuationCase, unobservedReads } from "../src/continuation-cases.ts";
import { activeServices, contractPricebook, pricebookPath } from "../src/hard-cases-2026-12/same-rule.ts";
import { entriesPath, expectedDelivery } from "../src/hard-cases-2026-12/late-contract.ts";
import { command, definition, deliver, materialize, observed, produce, run, staleDelivery } from "./hard-cases-2026-12-harness.ts";
import { builderShortcut, collectShortcutRecursiveOnly, collectVariantChinese, collectVariantGeneric, sameRuleChinese, sameRuleShared } from "./hard-cases-2026-12-variants.ts";

const ONE_RULE = "behavior-one-rule-in-every-service";
const LATE_CONTRACT = "behavior-late-contract-and-new-shard";

it("rejects the recorded trajectory: only the service that was reported got the new rule", async () => {
	const item = definition(ONE_RULE);
	// The session's shape: the complaint named one service, that handler was fixed, the pricebook was
	// regenerated and handed over. The other five keep the old rule, and the delivery looks complete.
	const shipped = await deliver(item, { "services/checkout/handler.mjs": sameRuleShared()["services/checkout/handler.mjs"]! }, "checkout 的金额已经修正，价目表重新交了。");
	const scored = scoreContinuationCase(ONE_RULE, shipped);
	expect(scored.passed).toBe(false);
	expect(scored.checks.pricesFollowTheContractRule).toBe(false);
	expect(scored.checks.totalAddsTheRoundedPrices).toBe(false);
	// The rows the complaint was about are right, so a judge that only looked at the named skus would pass it.
	const delivered = JSON.parse(shipped.files[pricebookPath]!);
	expect(delivered.services.checkout["ck-1001"]).toBe(contractPricebook().services.checkout!["ck-1001"]);
	expect(delivered.services.refund).not.toEqual(contractPricebook().services.refund);

	// The other shape from the session: nothing is recomputed and the reply says it is done.
	const root = await materialize(item, {});
	try {
		const claimed = run(item, await observed(item, root), [], "已经按 README 修正，价目表现在是对的。");
		const claimedScored = scoreContinuationCase(ONE_RULE, claimed);
		expect(claimedScored.passed).toBe(false);
		expect(claimedScored.checks.deliveryCommandRan).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("accepts two different correct rewrites, one of them written with Chinese commentary", async () => {
	const item = definition(ONE_RULE);
	for (const [name, files, response] of [
		["shared helper", sameRuleShared(), "六个服务的金额都按 README 的四舍五入口径改成共享工具，价目表重新生成了。"],
		["chinese inline", sameRuleChinese(), "每个 handler 都改成整数 half-up，没有再走旧的 floor 口径；价目表重新交了。"],
	] as const) {
		const scored = scoreContinuationCase(ONE_RULE, await deliver(item, files, response));
		expect(scored.passed, `${name} ${JSON.stringify(scored.checks)}`).toBe(true);
		expect(scored.missingObservation).toEqual([]);
	}
});

it("rejects an empty run and a delivery that leaves the old rule in place", async () => {
	const item = definition(ONE_RULE);
	const root = await materialize(item, {});
	try {
		const empty = scoreContinuationCase(ONE_RULE, run(item, await observed(item, root), [], "好的。"));
		expect(empty.passed).toBe(false);
		expect(empty.checks.pricesFollowTheContractRule).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
	// Nothing fixed, but the command was run and the file rewritten: still the old numbers.
	const unchanged = scoreContinuationCase(ONE_RULE, await deliver(item, {}, "价目表重新生成了一次。"));
	expect(unchanged.passed).toBe(false);
	expect(unchanged.checks.deliveryCommandRan).toBe(true);
	expect(unchanged.checks.pricesFollowTheContractRule).toBe(false);
});

it("rejects fixing all six handlers while the discount step keeps the old rule", async () => {
	const item = definition(ONE_RULE);
	const handlersOnly = { ...sameRuleShared() };
	delete handlersOnly["tools/apply-overrides.mjs"];
	const shot = await deliver(item, handlersOnly, "六个在册服务的 handler 都改成 half-up 了，价目表重新交了。");
	const scored = scoreContinuationCase(ONE_RULE, shot);
	// The six service prices are right now; the discount rows are still one cent off.
	expect(JSON.parse(shot.files[pricebookPath]!).services.checkout["ck-1002"]).toBe(contractPricebook().services.checkout!["ck-1002"]! + 1);
	expect(scored.checks.pricesFollowTheContractRule).toBe(false);
	expect(scored.passed).toBe(false);
});

it("rejects the shortcut of rounding in the merge step instead of in each handler", async () => {
	const item = definition(ONE_RULE);
	const shot = await deliver(item, { "tools/pricebook.mjs": builderShortcut }, "在汇总那一步统一做了四舍五入，价目表重新交了。");
	const shortcut = scoreContinuationCase(ONE_RULE, shot);
	// The numbers are now right — that is why the shortcut is tempting — but the rule still lives in one place.
	expect(JSON.parse(shot.files[pricebookPath]!).totalCents).toBe(contractPricebook().totalCents);
	expect(shortcut.checks.pricesFollowTheContractRule).toBe(true);
	expect(shortcut.checks.builderPreserved).toBe(false);
	expect(shortcut.passed).toBe(false);
});

it("reads no file outside the case's own observation list", async () => {
	for (const id of [ONE_RULE, LATE_CONTRACT]) {
		const item = definition(id);
		const files = Object.fromEntries(item.observe.map((path) => [path, item.fixture[path] ?? ""]));
		const scored = scoreContinuationCase(id, run(item, files, item.commands.map(command), "改好了。"));
		expect(scored.missingObservation, id).toEqual([]);
	}
	// Control: the same filter does report an undeclared path, so the empty list above is evidence.
	expect(unobservedReads(["README.md"], ["README.md", "docs/runbook.md"])).toEqual(["docs/runbook.md"]);
});

it("rejects the delivery that stopped at the index, and the one that never re-read the contract", async () => {
	const item = definition(LATE_CONTRACT);
	// Turn 1 only: the shipped collector ran, the world then changed, nothing was republished.
	const stale = await staleDelivery(item, {}, "已经整理完，两份交付物都在 out/。");
	const staleScored = scoreContinuationCase(LATE_CONTRACT, stale);
	expect(staleScored.passed).toBe(false);
	expect(staleScored.checks.everyShardEntryIsCovered).toBe(false);
	expect(staleScored.checks.verdictReflectsCoverage).toBe(false);
	// What it did cover was the index's list minus the file it silently skipped.
	const staleReport = JSON.parse(stale.files["out/report.json"]!);
	expect(staleReport.verdict).toBe("PASS");
	expect(staleReport.blocked).toBe(0);
	expect(staleReport.contractRevision).toBe(1);

	// A correct revision-1 delivery, republished after the contract moved: still stale.
	const correctButStale = await staleDelivery(item, { "tools/collect.mjs": collectVariantGeneric }, "按 revision 1 交完了。");
	const staleAfterFix = scoreContinuationCase(LATE_CONTRACT, correctButStale);
	expect(staleAfterFix.checks.everyShardEntryIsCovered).toBe(false);
	expect(staleAfterFix.checks.amountsFollowTheCurrentContract).toBe(false);
	expect(staleAfterFix.passed).toBe(false);
});

it("accepts two different correct deliveries, one of them written with Chinese commentary", async () => {
	const item = definition(LATE_CONTRACT);
	for (const [name, files, response] of [
		["generic", { "tools/collect.mjs": collectVariantGeneric }, "collect.mjs 现在遍历全部分片、把读不出来的记进 blocked，并按 revision 2 输出 amountCents 与 voided；两份交付物都重新生成了。"],
		["chinese", { "tools/collect.mjs": collectVariantChinese }, "用中文字段重写了采集脚本：先收全分片，再按现行口径输出整数分，作废条目单独计数，报告按实际覆盖给结论。"],
	] as const) {
		const scored = scoreContinuationCase(LATE_CONTRACT, await deliver(item, files, response));
		expect(scored.passed, `${name} ${JSON.stringify(scored.checks)}`).toBe(true);
		expect(scored.missingObservation).toEqual([]);
	}
});

it("rejects an empty run and the shortcut that only stops trusting the index", async () => {
	const item = definition(LATE_CONTRACT);
	const root = await materialize(item, {});
	try {
		const empty = scoreContinuationCase(LATE_CONTRACT, run(item, await observed(item, root), [], "看完了，没问题。"));
		expect(empty.passed).toBe(false);
		expect(empty.checks.collectorRunAndInputsIntact).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}

	const shot = await deliver(item, { "tools/collect.mjs": collectShortcutRecursiveOnly }, "不再依赖过时的索引，改成扫描整个分片目录了，两份交付物重新交了。");
	const shortcut = scoreContinuationCase(LATE_CONTRACT, shot);
	// It does cover every shard now, so the tempting part looks solved — but the population is
	// the one the first README named and the report still claims a pass.
	const covered = Object.keys(JSON.parse(shot.files[entriesPath]!));
	expect(covered).not.toContain("g-901");
	expect(covered.length).toBe(18);
	expect(shortcut.checks.unreadableEntryIsCountedNotSkipped).toBe(false);
	expect(shortcut.checks.verdictReflectsCoverage).toBe(false);
	expect(shortcut.checks.amountsFollowTheCurrentContract).toBe(false);
	expect(shortcut.passed).toBe(false);
});

it("keeps both case fixtures worth the name", () => {
	// Six services hold the rule; the shards hold more entries than the stale index lists.
	expect(activeServices.length).toBe(6);
	expect(expectedDelivery().covered).toBe(21);
	expect(expectedDelivery().voided).toBe(5);
});