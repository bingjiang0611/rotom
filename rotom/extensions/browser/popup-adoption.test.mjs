// Popup adoption runs inside an interaction that already succeeded. These cases pin the
// two properties that makes it safe: a refusal is reported with its reason and origin
// instead of being granted, and nothing here can turn a completed write into an error.
import assert from "node:assert/strict";
import test from "node:test";
import { worker } from "./owner-fixture.mjs";

const moduleUrl = (path) => new URL(`./chrome-extension/${path}`, import.meta.url).href;

/** A fake Chrome whose popups are ordinary tabs the caller can open, group and attach. */
async function adoptionFixture(t, { failAttach = false, failGroup = false } = {}) {
	const { api } = await worker(t);
	const tabs = new Map([
		[1, { id: 1, windowId: 2, status: "complete", url: "https://shop.test/cart", autoDiscardable: true }],
		[5, { id: 5, windowId: 2, status: "complete", url: "https://shop.test/pay", autoDiscardable: true }],
		[6, { id: 6, windowId: 2, status: "loading", url: "https://other.test/offer", autoDiscardable: true }],
	]);
	const calls = [];
	api.tabs.get = async (id) => {
		const tab = tabs.get(id);
		if (!tab) throw new Error("No tab with id");
		return { ...tab };
	};
	api.tabs.query = async () => [...tabs.values()].map((tab) => ({ ...tab }));
	api.tabs.update = async (id, properties) => { calls.push({ method: "tabs.update", id, properties }); return { ...tabs.get(id) }; };
	api.tabs.group = async (options) => { if (failGroup) throw new Error("group failed"); calls.push({ method: "tabs.group", options }); return 42; };
	api.tabGroups.update = async (groupId, options) => { calls.push({ method: "tabGroups.update", groupId, options }); return {}; };
	api.debugger.getTargets = async () => [...tabs.keys()].map((tabId) => ({ tabId, id: `target-${tabId}`, type: "page", attached: false, url: tabs.get(tabId).url }));
	api.debugger.attach = async (target) => { if (failAttach) throw new Error("Another debugger is already attached"); calls.push({ method: "debugger.attach", target }); };
	api.debugger.sendCommand = async (target, method) => { calls.push({ method, tabId: target?.tabId }); return {}; };
	api.storage.session.set = async (payload) => { calls.push({ method: "storage.set", keys: Object.keys(payload) }); };
	api.storage.session.remove = async () => undefined;
	const stateModule = await import(moduleUrl("relay-state.js"));
	const { adoptSpawnedTabsV1, aftermathForActionV1 } = await import(moduleUrl("relay-aftermath.js"));
	const state = stateModule.createSessionState("popup-session");
	state.generation = "gen-1";
	state.tabsByName.set("cart", { tabId: 1, documentGeneration: 1, url: "https://shop.test/cart", status: "complete", ownership: "agent", attached: true, detached: false });
	state.currentTabName = "cart";
	stateModule.sessionStates.set(state.sessionId, state);
	t.after(() => stateModule.sessionStates.delete(state.sessionId));
	const item = state.tabsByName.get("cart");
	return { state, item, stateModule, adoptSpawnedTabsV1, aftermathForActionV1, calls, tabs };
}

test("主 Agent 的弹窗按顺序命名并归属，reservation 结束后释放", async (t) => {
	const { state, item, stateModule, adoptSpawnedTabsV1 } = await adoptionFixture(t);
	const result = await adoptSpawnedTabsV1({ state, item, spawnedTabIds: [5, 6], allowedOrigins: undefined, assertOperation: () => undefined });
	assert.equal(result.adopted, 2);
	assert.deepEqual(result.newTabs.map((tab) => [tab.tabId, tab.status, tab.tabName]), [[5, "adopted", "popup-1"], [6, "adopted", "popup-2"]]);
	assert.equal(state.tabsByName.get("popup-1").url, "https://shop.test/pay");
	assert.equal(state.tabsByName.get("popup-1").ownership, "agent", "弹窗与原标签同一套归属语义");
	assert.equal(state.tabsByName.get("popup-1").restoreAutoDiscardable, true, "已做丢弃保护并记录如何还原");
	assert.equal(stateModule.tabReservations.size, 0, "归属完成后不能留下 reservation");
	assert.equal(state.currentTabName, "cart", "已有当前标签时不抢占它");
});

test("子 Agent 缺租约时只上报 needs-approval + reason + origin，不写入 state", async (t) => {
	const { state, item, adoptSpawnedTabsV1 } = await adoptionFixture(t);
	state.agentId = "run_child";
	const result = await adoptSpawnedTabsV1({ state, item, spawnedTabIds: [5, 6], allowedOrigins: ["https://shop.test"], assertOperation: () => undefined });
	assert.deepEqual(result.newTabs, [
		{ tabId: 5, url: "https://shop.test/pay", status: "adopted", tabName: "popup-1" },
		{ tabId: 6, url: "https://other.test/offer", status: "needs-approval", reason: "lease" },
	]);
	assert.equal(state.tabsByName.has("popup-2"), false, "被拒的弹窗不占名字");
	const aftermath = await adoptSpawnedTabsV1({ state, item, spawnedTabIds: [6], allowedOrigins: undefined, assertOperation: () => undefined });
	assert.deepEqual(aftermath.newTabs.map((tab) => [tab.status, tab.reason]), [["needs-approval", "lease"]], "没有 allowedOrigins 的子 Agent 一律不归属");
});

test("配额超限与缺租约分开上报，且都带 origin", async (t) => {
	const { state, item, adoptSpawnedTabsV1 } = await adoptionFixture(t);
	state.tabQuotas = { ...state.tabQuotas, maxTabsPerAgent: 1 };
	const result = await adoptSpawnedTabsV1({ state, item, spawnedTabIds: [5], allowedOrigins: undefined, assertOperation: () => undefined });
	assert.deepEqual(result.newTabs, [{ tabId: 5, url: "https://shop.test/pay", status: "needs-approval", reason: "quota" }]);
	assert.equal(state.tabsByName.has("popup-1"), false);
});

test("分组或 attach 失败时回滚干净，并把交互继续当作成功", async (t) => {
	for (const [options, reason] of [[{ failGroup: true }, "group-failed"], [{ failAttach: true }, "attach-failed"]]) {
		const { state, item, stateModule, adoptSpawnedTabsV1 } = await adoptionFixture(t, options);
		const result = await adoptSpawnedTabsV1({ state, item, spawnedTabIds: [5], allowedOrigins: undefined, assertOperation: () => undefined });
		assert.deepEqual(result.newTabs, [{ tabId: 5, url: "https://shop.test/pay", status: "adoption-failed", reason }]);
		assert.equal(result.adopted, 0);
		assert.equal(state.tabsByName.has("popup-1"), false, "失败后不能留下半个条目");
		assert.equal(stateModule.tabReservations.size, 0, "失败后必须释放 reservation");
	}
});

test("归属过程中的取消不会把已完成的交互变成异常", async (t) => {
	const { state, item, adoptSpawnedTabsV1 } = await adoptionFixture(t);
	let calls = 0;
	const assertOperation = () => { calls += 1; if (calls > 2) throw new Error("operation cancelled: owner lost"); };
	const result = await adoptSpawnedTabsV1({ state, item, spawnedTabIds: [5, 6], allowedOrigins: undefined, assertOperation });
	assert.equal(Array.isArray(result.newTabs), true);
	assert.equal(result.adopted, 0, "取消后不再声称归属成功");
});

test("两个交互并发归属时名字与状态串行分配", async (t) => {
	const { state, item, adoptSpawnedTabsV1 } = await adoptionFixture(t);
	const [first, second] = await Promise.all([
		adoptSpawnedTabsV1({ state, item, spawnedTabIds: [5], allowedOrigins: undefined, assertOperation: () => undefined }),
		adoptSpawnedTabsV1({ state, item, spawnedTabIds: [6], allowedOrigins: undefined, assertOperation: () => undefined }),
	]);
	const names = [first.newTabs[0].tabName, second.newTabs[0].tabName].sort();
	assert.deepEqual(names, ["popup-1", "popup-2"], "并发也不能抢同一个名字");
	assert.equal(state.tabsByName.size, 3);
});

test("aftermath 用原标签的网络缓冲取状态，不切到弹窗", async (t) => {
	const { state, item, aftermathForActionV1 } = await adoptionFixture(t);
	const capture = await import(moduleUrl("relay-capture.js"));
	capture.networkEnabledTabIds.add(1);
	capture.networkCapture.started(1, { requestId: "nav", url: "https://a.test/", resourceType: "Document", at: 1 });
	capture.networkCapture.responded(1, { requestId: "nav", status: 301 });
	const hop = capture.networkCapture.started(1, { requestId: "nav", url: "https://shop.test/cart", resourceType: "Document", at: 2 });
	hop.redirected = true;
	capture.networkCapture.responded(1, { requestId: "nav", status: 200 });
	t.after(() => capture.networkEnabledTabIds.delete(1));
	const aftermath = await aftermathForActionV1({ state, item, from: "https://a.test/", generationChanged: true, spawnedTabIds: [5], allowedOrigins: undefined, assertOperation: () => undefined });
	assert.equal(aftermath.httpStatus, 200, "状态来自原标签的 Document 请求");
	assert.equal(aftermath.redirects, 1, "跨 URL 跳转计入一次");
	assert.equal(aftermath.navigated, true);
	assert.deepEqual(aftermath.newTabs?.map((tab) => tab.status), ["adopted"]);
});