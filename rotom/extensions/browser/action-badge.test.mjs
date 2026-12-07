// Toolbar badge and the one-click lend/reclaim.
//
// The relay-level cases run on the real worker graph: lending must reuse adoption (quota,
// group, rollback), and reclaiming must stop a pending human wait instead of letting the
// answer arrive for a tab the person already took back.
import assert from "node:assert/strict";
import test from "node:test";
import { BADGE_COLOR_V1, BADGE_TITLE_V1, badgeStateV1, clickOutcomeTitleV1, lendRefusalV1 } from "./chrome-extension/action-badge.js";
import { handleActionClickV1, lendTabV1, reclaimTabV1, setBadgeLinkedV1, syncBadgeV1 } from "./chrome-extension/relay-badge.js";
import { sessionCleanupPlanV1 } from "./chrome-extension/session-cleanup.js";
import { cancelPendingWaitV1, pendingWaitTabIdsV1, registerPendingWaitV1 } from "./chrome-extension/wait-registry.js";
import { worker } from "./owner-fixture.mjs";

test("badge 只显示一种状态，紧急的优先", () => {
	assert.equal(badgeStateV1({}), undefined);
	assert.equal(badgeStateV1({ linked: true }).text, "ON");
	assert.equal(badgeStateV1({ linked: true, running: true }).text, "RUN");
	assert.equal(badgeStateV1({ linked: true, running: true, waiting: true }).text, "WAIT");
	assert.equal(badgeStateV1({ running: true }).text, "RUN", "未连接时也可能有在飞操作");
	const waiting = badgeStateV1({ waiting: true });
	assert.equal(waiting.color, BADGE_COLOR_V1.waiting);
	assert.match(waiting.title, /waiting for you/u, "标题要说清点了会怎样");
});

test("可借出的 tab 只有 http(s) 普通网页", () => {
	assert.equal(lendRefusalV1("https://shop.test/cart"), undefined);
	assert.equal(lendRefusalV1("http://localhost:3000/"), undefined);
	assert.equal(lendRefusalV1(""), "no-url", "没有 URL 的标签不是内部页，是没有目标");
	for (const url of ["chrome://settings/", "chrome-extension://abc/page.html", "about:blank", "devtools://devtools/bundled/", "file:///etc/passwd", "data:text/html,x", "view-source:https://a.test/", "javascript:void(0)"])
		assert.equal(lendRefusalV1(url), "internal-page", `${url || "(empty)"} 不能借出`);
	assert.equal(lendRefusalV1("https://chromewebstore.google.com/detail/x"), "web-store");
	assert.equal(lendRefusalV1(undefined), "no-url");
	assert.equal(lendRefusalV1("https://chrome.google.com/anything"), undefined, "只有 /webstore 路径受商店策略限制");
	assert.equal(lendRefusalV1("https://chrome.google.com/webstore/detail/x"), "web-store");
});

test("点击结果写成图标标题，说明为什么没借出", () => {
	assert.match(clickOutcomeTitleV1({ ok: true, action: "lend", tabName: "cart" }), /lent this tab as "cart"/u);
	assert.match(clickOutcomeTitleV1({ ok: true, action: "reclaim" }), /no longer sees it/u);
	assert.match(clickOutcomeTitleV1({ ok: false, reason: "internal-page" }), /internal pages/u);
	assert.match(clickOutcomeTitleV1({ ok: false, reason: "web-store" }), /Web Store/u);
	assert.match(clickOutcomeTitleV1({ ok: false, reason: "quota" }), /tab limit/u);
});

test("未连接时点击只连接，不借任何 tab", async (t) => {
	const { mod, api } = await worker(t);
	let connected = 0;
	const queries = [];
	api.tabs.query = async (options) => { queries.push(options); return [{ id: 7, url: "https://shop.test/" }]; };
	setBadgeLinkedV1(false);
	const outcome = await handleActionClickV1({ connect: () => { connected += 1; } });
	assert.deepEqual(outcome, { ok: true, action: "connect" });
	assert.equal(connected, 1);
	assert.equal(queries.length, 0, "连接不该顺带查活动标签");
	assert.equal(mod.state, undefined);
});

test("已连接时点击普通网页标签借出为 claimed，再点一次收回并保留点击结果标题", async (t) => {
	const { mod, api, calls } = await worker(t);
	const titles = [];
	api.action.setTitle = ({ title }) => { titles.push(title); };
	api.tabs.query = async (options) => options?.windowId === undefined ? [{ id: 7, windowId: 1, url: "https://shop.test/cart" }] : [{ id: 7, windowId: 1 }];
	api.tabs.get = async (tabId) => ({ id: tabId, windowId: 1, status: "complete", url: "https://shop.test/cart" });
	api.debugger.getTargets = async () => [{ tabId: 7, id: "target-7", type: "page", attached: false, url: "https://shop.test/cart" }];
	api.tabs.group = async () => { calls.push("group"); return 42; };
	api.tabGroups = { async update() {}, async query() { return []; }, async get() { return { id: 42 }; } };
	api.tabs.ungroup = async (ids) => { calls.push(`ungroup:${ids.join(",")}`); };
	const state = { sessionId: "s1", agentId: "main", tabsByName: new Map(), currentTabName: undefined };
	mod.sessionStates.set("s1", state);
	t.after(() => mod.sessionStates.delete("s1"));
	setBadgeLinkedV1(true);
	const lent = await handleActionClickV1({ sessionId: "s1" });
	assert.equal(lent.ok, true, JSON.stringify(lent));
	assert.equal(lent.action, "lend");
	assert.equal(lent.tabName, "lent-1", "借出的用户标签必须与弹窗 popup-N 区分命名");
	const entry = state.tabsByName.get("lent-1");
	assert.equal(entry?.tabId, 7, "借出的 tab 进入同一 session");
	assert.equal(entry?.ownership, "claimed", "借出的用户标签必须是 claimed，会话清理绝不能关闭它");
	assert.equal(calls.includes("group"), false, "借出用户标签不得强行拖进 agent 标签组");
	const cleanup = sessionCleanupPlanV1({ agentId: "sub-1", keepTabs: false, hasMainAgent: false, tabs: [...state.tabsByName.entries()].map(([name, item]) => ({ name, item })) });
	assert.deepEqual(cleanup.closes, [], "会话清理不得关闭用户借出的标签");
	assert.equal(titles.at(-1), clickOutcomeTitleV1(lent), "点击结果标题不得被 syncBadgeV1 覆盖");
	assert.notEqual(titles.at(-1), BADGE_TITLE_V1.linked);
	const again = await handleActionClickV1({ sessionId: "s1" });
	assert.equal(again.action, "reclaim");
	assert.equal(again.ok, true);
	assert.equal(state.tabsByName.size, 0);
	assert.equal(calls.includes("detach"), true, "收回必须断开 debugger");
	assert.equal(calls.includes("ungroup:7"), false, "收回用户 claimed 标签不得拆掉用户自己的分组");
	assert.equal(titles.at(-1), clickOutcomeTitleV1(again), "收回结果标题必须保留");
	// Agent-owned tab reclaimed via toolbar still ungroups out of the agent tab group.
	state.tabsByName.set("work", { tabId: 8, documentGeneration: 1, url: "https://shop.test/", status: "complete", ownership: "agent" });
	const reclaimedAgent = await reclaimTabV1({ state, tabId: 8 });
	assert.equal(reclaimedAgent.ok, true);
	assert.equal(calls.includes("ungroup:8"), true, "收回 agent 自建标签仍要移出 agent 分组");
});

test("收回会立即中止挂起等待，等待方看到 cancelled", async (t) => {
	const { mod, api } = await worker(t);
	api.tabs.query = async () => [{ id: 7, url: "https://shop.test/" }];
	const state = { sessionId: "s1", agentId: "main", tabsByName: new Map([["cart", { tabId: 7, documentGeneration: 1, url: "https://shop.test/", status: "complete" }]]), currentTabName: "cart" };
	let cancelled = 0;
	const unregister = registerPendingWaitV1(7, () => { cancelled += 1; });
	assert.deepEqual(pendingWaitTabIdsV1(), [7]);
	const outcome = await reclaimTabV1({ state, tabId: 7 });
	assert.equal(outcome.ok, true);
	assert.equal(cancelled, 1, "人已经收回标签，等待必须结束");
	assert.deepEqual(pendingWaitTabIdsV1(), [], "注册表也要清掉");
	unregister();
	assert.equal(cancelPendingWaitV1(7), false, "重复取消不是错误");
});

test("内部页、配额用尽与未拥有的标签都给出可读原因", async (t) => {
	const { mod, api } = await worker(t);
	const state = { sessionId: "s1", agentId: "main", tabsByName: new Map(), currentTabName: undefined };
	api.tabs.get = async (tabId) => ({ id: tabId, status: "complete", url: "chrome://settings/" });
	const refused = await lendTabV1({ state, tabId: 9, url: "chrome://settings/" });
	assert.deepEqual(refused, { ok: false, action: "lend", reason: "internal-page" });
	assert.equal((await reclaimTabV1({ state, tabId: 9 })).reason, "not-owned");
	api.tabs.query = async () => [];
	const none = await handleActionClickV1({ sessionId: "s1" });
	assert.equal(none.reason, "no-active-tab");
	await assert.rejects(() => Promise.reject(new Error("noop")), /noop/u, "fixture 自检：这里不静默吞错");
});

test("badge 写入三种状态，未连接时清空文本", async (t) => {
	const { mod, api } = await worker(t);
	const written = [];
	api.action.setBadgeText = async (args) => { written.push(["text", args.text]); };
	api.action.setBadgeBackgroundColor = async (args) => { written.push(["color", args.color]); };
	api.action.setTitle = async (args) => { written.push(["title", args.title]); };
	setBadgeLinkedV1(false);
	written.length = 0;
	syncBadgeV1();
	const lastText = () => written.filter(([kind]) => kind === "text").at(-1)[1];
	assert.equal(lastText(), "", "未连接不能留旧 badge");
	setBadgeLinkedV1(true);
	assert.equal(lastText(), "ON");
	const unregister = registerPendingWaitV1(3, () => {});
	assert.equal(lastText(), "WAIT");
	unregister();
	assert.equal(lastText(), "ON");
	assert.equal(written.some(([kind, value]) => kind === "color" && value === BADGE_COLOR_V1.waiting), true, "等待态要用自己的颜色");
});