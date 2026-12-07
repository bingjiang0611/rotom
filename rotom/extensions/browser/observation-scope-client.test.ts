// Client side of scope/diff/context: the parameters are validated before dispatch, and the
// three reports are refused when they contradict themselves (a narrowed read claiming
// completeness, a "fresh" baseline carrying deltas).
import assert from "node:assert/strict";
import test from "node:test";
import { OBSERVATION_CONTEXT_MAX_V1, observationQueryV1, sanitizeObservationContextV1, sanitizeObservationDiffV1, sanitizeObservationScopeV1, snapshotExtrasV1 } from "./observation-scope.ts";
import { sanitizeBrowserObservationV1 } from "./browser-relay-sanitize.ts";

const observation = (extra = {}) => ({
	schemaVersion: 1,
	kind: "rotom-browser-observation",
	tabName: "shop",
	tabId: 1,
	documentGeneration: 1,
	observationEpoch: 2,
	url: "https://shop.test/cart",
	title: "Cart",
	status: "complete",
	nodes: [{ ref: "ax_1_r_1", role: "button", name: "Pay" }],
	truncated: false,
	contentCoverage: "rendered-dom",
	contentComplete: false,
	...extra,
});

test("extras 只允许 snapshot_visible，且 context 必须有查询", () => {
	assert.deepEqual(snapshotExtrasV1({}, false, "snapshot_visible"), {});
	assert.deepEqual(snapshotExtrasV1({ scope: "auto", diff: true }, false, "snapshot_visible"), { scope: "auto", diff: true });
	assert.throws(() => snapshotExtrasV1({ scope: "auto" }, false, "snapshot"), /snapshot_visible/u);
	assert.throws(() => snapshotExtrasV1({ diff: true }, false, "read_full"), /snapshot_visible/u);
	assert.throws(() => snapshotExtrasV1({ scope: "main" }, false, "snapshot_visible"), /scope/u);
	assert.throws(() => snapshotExtrasV1({ diff: "yes" }, false, "snapshot_visible"), /diff/u);
	assert.throws(() => snapshotExtrasV1({ context: 0 }, true, "snapshot_visible"), /context/u);
	assert.throws(() => snapshotExtrasV1({ context: OBSERVATION_CONTEXT_MAX_V1 + 1 }, true, "snapshot_visible"), /context/u);
	assert.throws(() => snapshotExtrasV1({ context: 2 }, false, "snapshot_visible"), /text 或 role/u);
	assert.deepEqual(snapshotExtrasV1({ context: 2 }, true, "snapshot_visible"), { context: 2 });
});

test("查询参数与 observationQueryV1 一致，空字符串被拒", () => {
	assert.deepEqual(observationQueryV1({ text: "Pay", role: "button" }), { text: "Pay", role: "button", filtered: true });
	assert.deepEqual(observationQueryV1({}), { filtered: false });
	assert.throws(() => observationQueryV1({ text: "" }), /text/u);
	assert.throws(() => observationQueryV1({ text: "a\0b" }), /text/u);
	assert.throws(() => observationQueryV1({ role: "x".repeat(129) }), /role/u);
});

test("缩域报告必须点名被省略区域，且不能与 contentComplete 并存", () => {
	assert.deepEqual(sanitizeObservationScopeV1({ requested: "auto", applied: "main", omittedRegions: ["nav", "bogus"] }), { requested: "auto", applied: "main", omittedRegions: ["nav"] });
	assert.deepEqual(sanitizeObservationScopeV1({ requested: "auto", applied: "none", reason: "multiple-main" }), { requested: "auto", applied: "none", reason: "multiple-main" });
	assert.throws(() => sanitizeObservationScopeV1({ requested: "auto", applied: "main" }), /omittedRegions/u);
	assert.throws(() => sanitizeObservationScopeV1({ requested: "auto", applied: "partial" }), /scope/u);
	assert.equal(sanitizeObservationScopeV1(undefined), undefined);
	assert.throws(() => sanitizeBrowserObservationV1(observation({ scope: { requested: "auto", applied: "main", omittedRegions: ["nav"] }, contentComplete: true, contentCoverage: "scroll-end" })), /contentComplete/u);
});

test("增量报告：fresh 基线不能带增量，节点逐字段收敛", () => {
	assert.deepEqual(sanitizeObservationDiffV1({ baseline: "fresh", added: [], removed: [], changed: [], truncated: false }), { baseline: "fresh", added: [], removed: [], changed: [], truncated: false });
	assert.throws(() => sanitizeObservationDiffV1({ baseline: "fresh", added: [{ ref: "a", role: "button", name: "x" }] }), /fresh/u);
	assert.throws(() => sanitizeObservationDiffV1({ baseline: "later" }), /baseline/u);
	const diff = sanitizeObservationDiffV1({ baseline: "previous", added: [{ ref: "ax_1_r_9", role: "link", name: "Next", value: "leak" }], removed: [], changed: [], truncated: true });
	assert.deepEqual(diff.added, [{ ref: "ax_1_r_9", role: "link", name: "Next" }], "只保留契约字段");
	assert.equal(diff.truncated, true);
	assert.throws(() => sanitizeObservationDiffV1({ baseline: "previous", added: Array.from({ length: 51 }, (_, index) => ({ ref: `r${index}`, role: "link", name: "x" })) }), /added/u);
});

test("context 报告与节点标记一起通过校验", () => {
	assert.deepEqual(sanitizeObservationContextV1({ requested: 2, emitted: 3 }), { requested: 2, emitted: 3 });
	assert.deepEqual(sanitizeObservationContextV1({ requested: 2, emitted: 3, truncated: true }), { requested: 2, emitted: 3, truncated: true });
	assert.throws(() => sanitizeObservationContextV1({ requested: 0, emitted: 1 }), /requested/u);
	assert.throws(() => sanitizeObservationContextV1({ requested: 2, emitted: 99 }), /emitted/u);
	const value = sanitizeBrowserObservationV1(observation({
		nodes: [{ ref: "ax_1_r_1", role: "textbox", name: "Email", context: true }, { ref: "ax_1_r_2", role: "button", name: "Pay" }],
		selection: { text: "pay", sourceNodes: 2, scannedAxNodes: 2, scanTruncated: false, matchesTruncated: false, context: { requested: 1, emitted: 1 } },
	}));
	assert.equal(value.nodes[0].context, true);
	assert.equal(value.nodes[1].context, undefined);
	assert.deepEqual(value.selection?.context, { requested: 1, emitted: 1 });
	assert.match(value.digest, /^[0-9a-f]{16,}/u, "delta 与 scope 都进 digest，篡改会被发现");
	const plain = sanitizeBrowserObservationV1(observation());
	assert.notEqual(plain.digest, value.digest);
});