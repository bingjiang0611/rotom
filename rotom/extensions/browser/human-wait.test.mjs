// The human wait is the one operation that normally does nothing for minutes. These cases
// pin what matters: it returns a decision instead of hanging, it cleans the card up on every
// path, a navigation inside the budget re-installs it, and a non-http(s) tab is refused
// before anything is injected.
import assert from "node:assert/strict";
import test from "node:test";
import { requestHumanInterventionV1, humanInterventionDeadlineMsV1 } from "./chrome-extension/relay-human.js";

/** A debugger channel that records commands and lets each case decide what evaluate returns. */
function fixture(t, { onEvaluate, frame = "f1" } = {}) {
	const commands = [];
	const listeners = new Set();
	const api = {
		debugger: {
			onEvent: { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener) },
			async sendCommand(target, method, params) {
				commands.push({ tabId: target.tabId, method, params });
				if (method === "Page.getFrameTree") return { frameTree: { frame: { id: frame } } };
				if (method === "Page.createIsolatedWorld") return { executionContextId: commands.filter((command) => command.method === "Page.createIsolatedWorld").length + 10 };
				if (method === "Runtime.evaluate") return onEvaluate({ params, commands }) ?? {};
				return {};
			},
		},
	};
	globalThis.chrome = api;
	t.after(() => { delete globalThis.chrome; });
	return { commands, listeners, api, fire: (method, params) => { for (const listener of [...listeners]) listener({ tabId: 1 }, method, params); } };
}

const item = { tabId: 1, documentGeneration: 1, url: "https://shop.test/checkout", ownership: "agent" };
const noAssert = () => undefined;
const evaluatedExpressions = (commands) => commands.filter((command) => command.method === "Runtime.evaluate").map((command) => command.params.expression);

test("人工点击后立即返回 continue，并在同一世界内清理卡片", async (t) => {
	const { commands } = fixture(t, { onEvaluate: () => ({ result: { value: { decision: "continue", at: 7 } } }) });
	const result = await requestHumanInterventionV1({ item, payload: { reason: "确认支付", timeoutMs: 5_000 }, assertOperation: noAssert });
	assert.equal(result.decision, "continue");
	assert.equal(result.origin, "https://shop.test");
	assert.equal(result.reason, "确认支付");
	assert.equal(result.installations, 1);
	assert.equal(result.waitedMs >= 0, true);
	const expressions = evaluatedExpressions(commands);
	assert.equal(expressions.length, 2, "一次安装 + 一次清理");
	assert.match(expressions[0], /attachShadow\(\{ mode: "closed" \}\)/u);
	assert.match(expressions[1], /rotom-human-intervention/u, "清理按 host id 移除");
});

test("超时返回 timeout 而不是挂住，并且卡片照样被移除", async (t) => {
	const { commands } = fixture(t, { onEvaluate: () => new Promise(() => {}) });
	const result = await requestHumanInterventionV1({ item, payload: { timeoutMs: 1_000 }, assertOperation: noAssert });
	assert.equal(result.decision, "timeout");
	assert.equal(result.waitedMs >= 1_000, true, "等满预算才判定超时");
	assert.equal(evaluatedExpressions(commands).length, 2, "超时也必须清理");
});

test("等待期间页面跳转会换世界重挂一次，不打断预算", async (t) => {
	let installations = 0;
	const holder = fixture(t, {
		onEvaluate: ({ params }) => {
			if (!params.expression.includes("attachShadow")) return { result: { value: true } };
			installations += 1;
			if (installations === 1) {
				// 第一次安装后立刻模拟一次主框架导航：卡片所在的世界随文档一起消失
				setImmediate(() => holder.fire("Page.frameNavigated", { frame: { id: "f2" } }));
				return new Promise(() => {});
			}
			return { result: { value: { decision: "cancel", at: 9 } } };
		},
	});
	const result = await requestHumanInterventionV1({ item, payload: { timeoutMs: 5_000 }, assertOperation: noAssert });
	assert.equal(result.installations, 2, "导航后重新安装一次");
	assert.equal(result.decision, "cancel", "第二次安装拿到的是人的决定");
	const worlds = holder.commands.filter((command) => command.method === "Page.createIsolatedWorld");
	assert.equal(worlds.length, 2);
	assert.notEqual(worlds[0].params.worldName, worlds[1].params.worldName, "每次安装用独立世界，避免复用失效的 context");
});

test("子框架导航不算页面跳转，不会误触发重挂", async (t) => {
	const holder = fixture(t, { onEvaluate: () => ({ result: { value: { decision: "continue" } } }) });
	const pending = requestHumanInterventionV1({ item, payload: { timeoutMs: 5_000 }, assertOperation: noAssert });
	await new Promise((resolve) => setImmediate(resolve));
	holder.fire("Page.frameNavigated", { frame: { id: "sub", parentId: "f1" } });
	const result = await pending;
	assert.equal(result.installations, 1);
});

test("非 http(s) 标签直接拒绝，不注入任何东西", async (t) => {
	const { commands } = fixture(t);
	await assert.rejects(() => requestHumanInterventionV1({ item: { ...item, url: "chrome://extensions/" }, payload: {}, assertOperation: noAssert }), /http\(s\)/u);
	assert.equal(commands.length, 0, "内部页连 CDP 命令都不发");
});

test("操作 deadline 覆盖人的预算，并留出清理余量", () => {
	assert.equal(humanInterventionDeadlineMsV1({ timeoutMs: 60_000 }), 66_000);
	assert.equal(humanInterventionDeadlineMsV1(undefined), 126_000);
	assert.equal(humanInterventionDeadlineMsV1({ timeoutMs: 10 }), 7_000, "过小的预算被夹紧，deadline 仍大于等待");
});