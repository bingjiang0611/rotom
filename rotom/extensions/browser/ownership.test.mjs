// Tab ownership: late open cleanup, external close naming, placement reuse and
// discard protection.
import assert from "node:assert/strict";
import test from "node:test";
import { createOperationGuard } from "./chrome-extension/operation-guard.js";
import { collectListedOwnedTabs } from "./chrome-extension/tab-list-status.js";
import { worker, deferred } from "./owner-fixture.mjs";

test("late open cleanup reserves the unpublished tab until removal settles", { timeout: 5000 }, async (t) => {
	const { mod, api } = await worker(t); const created = deferred(), releaseCreate = deferred(), removing = deferred(), releaseRemove = deferred();
	api.tabs.create = async () => { created.resolve(); return releaseCreate.promise; };
	api.tabs.remove = async () => { removing.resolve(); await releaseRemove.promise; };
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old", tabsByName: new Map() }; const guard = createOperationGuard(state, 0);
	const pending = mod.handleOperation(state, "open", { tabName: "old", url: "https://example.test/" }, 0, guard.assert); const rejected = assert.rejects(pending, /invalidated/u);
	await created.promise; guard.invalidate(); releaseCreate.resolve({ id: 1 }); await removing.promise;
	api.tabs.get = async () => { throw new Error("claim reached Chrome"); };
	const claim = () => mod.handleOperation({ tabsByName: new Map() }, "claim", { tabName: "new", tabId: 1 }, 0, () => {});
	try { await assert.rejects(claim(), /already owned/u); }
	finally { releaseRemove.resolve(); await rejected; }
	await assert.rejects(claim(), /claim reached Chrome/u); assert.equal(state.tabsByName.size, 0);
});

test("open names an external close of the new tab instead of the grouping error", { timeout: 5000 }, async (t) => {
	const { mod, api } = await worker(t);
	let alive = true;
	api.tabs.create = async () => ({ id: 1, windowId: 7, status: "loading" });
	api.tabs.query = async () => { alive = false; return []; }; // closed before grouping sees it
	api.tabs.get = async (tabId) => { if (!alive) throw new Error(`No tab with id: ${tabId}.`); return { id: tabId }; };
	api.tabs.group = async () => 1;
	api.tabGroups.update = async () => {};
	const state = { epoch: 0, operationRevisions: new Map(), generation: "g", tabsByName: new Map(), retiredTabNames: new Map() };
	await assert.rejects(mod.handleOperation(state, "open", { tabName: "docs", url: "https://example.test/" }, 0, () => {}), /Chrome closed the new tab right after it was created/u);
	assert.equal(state.tabsByName.has("docs"), false);
	alive = true; api.tabs.query = async () => { alive = true; throw new Error("query unavailable"); };
	await assert.rejects(mod.handleOperation(state, "open", { tabName: "docs2", url: "https://example.test/" }, 0, () => {}), /query unavailable/u);
});

test("placement: agent-window 复用同一个窗口，窗口没了就重开", async (t) => {
	const { mod, api } = await worker(t);
	const created = [];
	let existing = { id: 40 };
	api.windows.get = async (windowId) => { if (!existing) throw new Error("No window with id: 40"); return { ...existing, id: windowId }; };
	api.windows.create = async (properties) => { created.push(properties); return { id: 40, tabs: [{ id: 77 }] }; };
	api.tabs.create = async (properties) => ({ id: 78, ...properties });
	const state = { tabsByName: new Map() };
	assert.equal((await mod.createAgentWindowTab(state, "https://example.test/a")).id, 77);
	assert.equal(state.agentWindowId, 40);
	assert.deepEqual(created, [{ url: "https://example.test/a", focused: false, type: "normal" }]);
	// Same agent, second tab: the window is reused, never focused.
	assert.equal((await mod.createAgentWindowTab(state, "https://example.test/b")).id, 78);
	assert.equal(created.length, 1);
	// The user closed the agent window: the next open makes a new one.
	existing = undefined;
	assert.equal((await mod.createAgentWindowTab(state, "https://example.test/c")).id, 77);
	assert.equal(created.length, 2);
	assert.equal(created[1].focused, false);
	assert.equal((await mod.createAgentWindowTab({ tabsByName: new Map(), agentWindowId: 41 }, "https://example.test/d")).id, 77);
});

test("discard protection 记下原值，释放时只恢复自己动过的 tab", async (t) => {
	const { mod, api } = await worker(t);
	const updates = [];
	api.tabs.get = async (tabId) => ({ id: tabId, autoDiscardable: tabId === 1 });
	api.tabs.update = async (tabId, properties) => { updates.push({ tabId, properties }); return { id: tabId, ...properties }; };
	assert.equal(await mod.protectFromDiscard(api, 1), true, "原本可丢弃的 tab 才需要恢复");
	assert.deepEqual(updates, [{ tabId: 1, properties: { autoDiscardable: false } }]);
	assert.equal(await mod.protectFromDiscard(api, 2), false, "已是不可丢弃的 tab 不记录恢复值");
	await mod.releaseDiscardProtection(api, { tabId: 1, restoreAutoDiscardable: true });
	assert.deepEqual(updates.at(-1), { tabId: 1, properties: { autoDiscardable: true } });
	// 没有记录就不写，避免把用户的设置改成默认值。
	const before = updates.length;
	await mod.releaseDiscardProtection(api, { tabId: 2 });
	assert.equal(updates.length, before);
	// tab 已关闭：释放失败不得抛错。
	api.tabs.update = async () => { throw new Error("No tab with id: 9"); };
	await mod.releaseDiscardProtection(api, { tabId: 9, restoreAutoDiscardable: true });
});
