// Narrowed, delta and contextual observations. The relay-level cases run on the real worker
// graph so the payload plumbing, the baseline lifetime and the honesty rules are checked
// together, not in isolation.
import assert from "node:assert/strict";
import test from "node:test";
import { contextWindowV1, mainScopePlanV1, observationDiffV1, scopedObservationCoverageV1 } from "./chrome-extension/observation-scope.js";
import { worker } from "./owner-fixture.mjs";

const ax = (id, role, name, childIds) => ({ nodeId: String(id), backendDOMNodeId: id, role: { value: role }, name: { value: name }, ...(childIds === undefined ? {} : { childIds: childIds.map(String) }) });

test("唯一 main 才缩域，并清点被跳过外围区域", () => {
	const nodes = [ax(1, "RootWebArea", "Shop", [2, 3, 6, 7]), ax(2, "banner", "Site header"), ax(3, "main", "Checkout", [4, 5]), ax(4, "textbox", "Email"), ax(5, "button", "Pay"), ax(6, "navigation", "Sections"), ax(7, "contentinfo", "Legal")];
	const plan = mainScopePlanV1(nodes);
	assert.equal(plan.applied, "main");
	assert.deepEqual([...plan.subtree].sort(), ["3", "4", "5"]);
	assert.deepEqual(plan.omittedRegions, ["nav", "header", "footer"], "省略的区域必须点名，不能只说“缩域了”");
	assert.deepEqual(mainScopePlanV1([ax(1, "banner", "x")]), { applied: "none", reason: "no-main", omittedRegions: [] });
	assert.equal(mainScopePlanV1([ax(1, "main", "a"), ax(2, "main", "b")]).reason, "multiple-main", "多个 main 时不能替模型挑一个");
});

test("缩域的覆盖报告永不声明完整", () => {
	const coverage = scopedObservationCoverageV1({ applied: "main", omittedRegions: ["nav"] }, { contentComplete: true, contentCoverage: "scroll-end" });
	assert.equal(coverage.contentComplete, false);
	assert.equal(coverage.contentCoverage, "scroll-end", "不改变 coverage 来源，只撤掉 complete");
	assert.equal(coverage.scopeApplied, "main");
	assert.deepEqual(scopedObservationCoverageV1({ applied: "none", reason: "no-main" }, { contentComplete: false }), { contentComplete: false });
});

test("增量按 ref 识别增删改，超出上限就标记截断", () => {
	const previous = [{ ref: "a", role: "button", name: "Save" }, { ref: "b", role: "textbox", name: "Email" }, { ref: "c", role: "link", name: "Gone" }];
	const current = [{ ref: "a", role: "button", name: "Save and close" }, { ref: "b", role: "textbox", name: "Email" }, { ref: "d", role: "link", name: "New" }];
	const diff = observationDiffV1(previous, current);
	assert.deepEqual(diff.added.map((node) => node.ref), ["d"]);
	assert.deepEqual(diff.removed.map((node) => node.ref), ["c"]);
	assert.deepEqual(diff.changed.map((node) => node.ref), ["a"], "同名不同 ref 是新节点，不是改名");
	assert.equal(diff.truncated, false);
	const many = Array.from({ length: 80 }, (_, index) => ({ ref: `n${index}`, role: "button", name: `B${index}` }));
	const clipped = observationDiffV1([], many);
	assert.equal(clipped.added.length, 50);
	assert.equal(clipped.truncated, true);
});

test("上下文按 AX 顺序取邻居，超出节点上限时优先保留命中", () => {
	const window = contextWindowV1([2, 5], 8, 1);
	assert.deepEqual(window.indexes, [1, 2, 3, 4, 5, 6]);
	assert.equal(window.expanded, 4);
	assert.equal(window.truncated, false);
	const bounded = contextWindowV1([0, 100], 101, 3, 4);
	assert.deepEqual(bounded.indexes, [0, 1, 2, 100], "上限内先保命中，宁可少给上下文");
	assert.equal(bounded.truncated, true);
	assert.deepEqual(contextWindowV1([1], 3, 0).indexes, [1], "没有 context 就只回命中");
});

test("relay：scope=auto 只回 main 子树，文本与节点同一区域", async (t) => {
	const { mod, api } = await worker(t);
	const nodes = [ax(1, "RootWebArea", "Shop", [2, 3]), ax(2, "banner", "HEADER-SENTINEL"), ax(3, "main", "Checkout", [4]), ax(4, "button", "Pay")];
	let textCall;
	api.debugger.sendCommand = async (_target, method, params) => {
		if (method === "Accessibility.getFullAXTree") return { nodes };
		if (method === "Runtime.evaluate") { textCall = params.expression; return { result: { value: "MAIN-TEXT" } }; }
		return {};
	};
	const state = { tabsByName: new Map([["shop", { tabId: 1, targetId: "target", documentGeneration: 1, url: "https://shop.test/cart" }]]) };
	const result = await mod.handleOperation(state, "snapshot", { tabName: "shop", scope: "auto" }, 0);
	assert.deepEqual(result.nodes.filter((node) => node.role !== "document-text").map((node) => node.name), ["Checkout", "Pay"]);
	assert.equal(result.nodes.some((node) => node.name === "HEADER-SENTINEL"), false, "外围区域不能漏进来");
	assert.match(textCall, /window, "main, /u, "文本必须从同一区域取");
	assert.equal(result.scope.applied, "main");
	assert.deepEqual(result.scope.omittedRegions, ["header"]);
	assert.equal(result.contentComplete, false, "缩域不是完整读取");
});

test("relay：没有唯一 main 时缩域被放弃并说明原因", async (t) => {
	const { mod, api } = await worker(t);
	api.debugger.sendCommand = async (_target, method) => method === "Accessibility.getFullAXTree" ? { nodes: [ax(1, "RootWebArea", "Plain", [2]), ax(2, "button", "Go")] } : { result: { value: "TEXT" } };
	const state = { tabsByName: new Map([["plain", { tabId: 1, targetId: "target", documentGeneration: 1, url: "https://plain.test/" }]]) };
	const result = await mod.handleOperation(state, "snapshot", { tabName: "plain", scope: "auto" }, 0);
	assert.deepEqual(result.scope, { requested: "auto", applied: "none", reason: "no-main" });
	assert.equal(result.nodes.some((node) => node.name === "Go"), true, "放弃缩域后必须回完整视图");
});

test("relay：diff 相对上一次完整读取，换文档后基线作废", async (t) => {
	const { mod, api } = await worker(t);
	let tree = [ax(1, "RootWebArea", "A", [2]), ax(2, "button", "Save")];
	api.debugger.sendCommand = async (_target, method) => method === "Accessibility.getFullAXTree" ? { nodes: tree } : { result: { value: "TEXT" } };
	const item = { tabId: 1, targetId: "target", documentGeneration: 1, url: "https://a.test/" };
	const state = { tabsByName: new Map([["a", item]]) };
	const first = await mod.handleOperation(state, "snapshot", { tabName: "a", diff: true }, 0);
	assert.equal(first.diff.baseline, "fresh", "第一次没有可比的基线，不能编造删除");
	assert.deepEqual(first.diff.added, []);
	tree = [ax(1, "RootWebArea", "A", [2, 3]), ax(2, "button", "Save"), ax(3, "link", "Next")];
	const second = await mod.handleOperation(state, "snapshot", { tabName: "a", diff: true }, 0);
	assert.equal(second.diff.baseline, "previous");
	assert.deepEqual(second.diff.added.map((node) => node.name), ["Next"]);
	item.documentGeneration += 1;
	tree = [ax(1, "RootWebArea", "B", [2]), ax(2, "button", "Other")];
	const third = await mod.handleOperation(state, "snapshot", { tabName: "a", diff: true }, 0);
	assert.equal(third.diff.baseline, "fresh", "导航后旧基线描述的是已经不存在的文档");
	assert.deepEqual(third.diff.removed, []);
	const filtered = await mod.handleOperation(state, "snapshot", { tabName: "a", text: "other", diff: true }, 0);
	assert.equal(filtered.diff.baseline, "previous", "过滤查询仍可比，但不换基线");
	const afterFilter = await mod.handleOperation(state, "snapshot", { tabName: "a", diff: true }, 0);
	assert.deepEqual(afterFilter.diff.removed, [], "过滤结果不能覆盖完整读取的基线");
});

test("relay：context 给出命中前后邻居并标记来源", async (t) => {
	const { mod, api } = await worker(t);
	const nodes = [ax(1, "RootWebArea", "Form", [2]), ax(2, "textbox", "Email"), ax(3, "textbox", "Phone"), ax(4, "button", "Submit")];
	api.debugger.sendCommand = async (_target, method) => method === "Accessibility.getFullAXTree" ? { nodes } : { result: { value: "TEXT" } };
	const state = { tabsByName: new Map([["form", { tabId: 1, targetId: "target", documentGeneration: 1, url: "https://form.test/" }]]) };
	const result = await mod.handleOperation(state, "snapshot", { tabName: "form", text: "submit", context: 1 }, 0);
	assert.deepEqual(result.nodes.filter((node) => node.role !== "document-text").map((node) => [node.name, node.context === true]), [["Phone", true], ["Submit", false]]);
	assert.deepEqual(result.selection.context, { requested: 1, emitted: 1 });
	assert.equal(result.selection.sourceNodes, 5, "源节点数仍然是被搜索的全部（4 个 AX 节点 + 1 段正文）");
	await assert.rejects(() => mod.handleOperation(state, "snapshot", { tabName: "form", context: 99 }, 0), /context/u);
});