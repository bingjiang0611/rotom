// The human wait is the one operation that normally does nothing for minutes. These cases
// pin what matters: it returns a decision instead of hanging, it cleans the card up on every
// path, a navigation inside the budget re-installs it, and a non-http(s) tab is refused
// before anything is injected.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
	return { commands, listeners, api, fire: (method, params, tabId = 1) => { for (const listener of [...listeners]) listener({ tabId }, method, params); } };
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
	// 只有安装会挂住（页面计时器被节流）；清理必须当场返回，不能把等待再拉长一轮。
	const { commands } = fixture(t, { onEvaluate: ({ params }) => (params.expression.includes("attachShadow") ? new Promise(() => {}) : { result: { value: true } }) });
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
test("人工点击慢于 4 秒的框架预算仍然收到 continue", async (t) => {
	// 决策 evaluate 的预算是人的等待预算，不是框架命令的 4 秒：否则任何慢于 4 秒的人
	// 都会被判成 cancelled，而卡片还挂在页面上。
	fixture(t, {
		onEvaluate: ({ params }) => (params.expression.includes("attachShadow")
			? new Promise((resolve) => setTimeout(() => resolve({ result: { value: { decision: "continue", at: 5 } } }), 4_500))
			: { result: { value: true } }),
	});
	const startedAt = Date.now();
	const result = await requestHumanInterventionV1({ item, payload: { timeoutMs: 8_000 }, assertOperation: noAssert });
	assert.equal(result.decision, "continue");
	assert.equal(Date.now() - startedAt >= 4_500, true, "确实等了超过框架预算");
});

test("别的标签导航不会打断当前等待，只有本标签的主框架导航才会重挂", async (t) => {
	let installations = 0;
	const holder = fixture(t, {
		onEvaluate: ({ params }) => {
			if (!params.expression.includes("attachShadow")) return { result: { value: true } };
			installations += 1;
			if (installations === 1) {
				setImmediate(() => {
					holder.fire("Page.frameNavigated", { frame: { id: "other" } }, 2);
					holder.fire("Page.frameNavigated", { frame: { id: "sub", parentId: "f1" } }, 1);
				});
				return new Promise((resolve) => setTimeout(() => resolve({ result: { value: { decision: "continue" } } }), 60));
			}
			return { result: { value: { decision: "continue" } } };
		},
	});
	const result = await requestHumanInterventionV1({ item, payload: { timeoutMs: 5_000 }, assertOperation: noAssert });
	assert.equal(result.installations, 1, "其他标签的导航与子框架导航都不允许触发重挂");
	assert.equal(result.decision, "continue");
});

test("导航最多重挂 8 次，覆盖登录/OAuth/2FA 多跳", async (t) => {
	let installations = 0;
	const holder = fixture(t, {
		onEvaluate: ({ params }) => {
			if (!params.expression.includes("attachShadow")) return { result: { value: true } };
			installations += 1;
			setImmediate(() => holder.fire("Page.frameNavigated", { frame: { id: `f${installations}` } }));
			return new Promise(() => {});
		},
	});
	const result = await requestHumanInterventionV1({ item, payload: { timeoutMs: 20_000 }, assertOperation: noAssert });
	assert.equal(result.installations, 8, "上限是 8 次而不是 2 次");
	assert.equal(result.decision, "unavailable", "跳个不停时不冒充任何人的决定");
});

test("race 结束后清掉导航监听，不会泄漏到下一次等待", async (t) => {
	const holder = fixture(t, { onEvaluate: () => ({ result: { value: { decision: "cancel" } } }) });
	await requestHumanInterventionV1({ item, payload: { timeoutMs: 2_000 }, assertOperation: noAssert });
	assert.equal(holder.listeners.size, 0, "监听必须在 race 结束后移除");
});

test("service-worker 真实入口路由：hello → open → snapshot → request_human → devtools:demonstrate 无缺失导入", async (t) => {
	let onMessage;
	const responses = [];
	const waiters = new Map();
	const port = {
		onMessage: { addListener(fn) { onMessage = fn; } },
		onDisconnect: { addListener() {} },
		postMessage(message) {
			responses.push(message);
			const resolve = waiters.get(message.id);
			if (resolve) { waiters.delete(message.id); resolve(message); }
		},
		disconnect() {},
	};
	const noopEvent = () => ({ addListener() {}, removeListener() {} });
	globalThis.chrome = {
		debugger: {
			onEvent: noopEvent(),
			onDetach: noopEvent(),
			async getTargets() { return [{ tabId: 11, id: "t-11", type: "page", attached: false, url: "https://login.test/" }]; },
			async attach() {},
			async detach() {},
			async sendCommand(_target, method, params) {
				if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1", url: "https://login.test/" } } };
				if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
				if (method === "Accessibility.getFullAXTree") return { nodes: [{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Login" }, childIds: [] }] };
				if (method === "Runtime.evaluate") {
					if (params?.expression?.includes("attachShadow")) return { result: { value: { decision: "continue", at: Date.now() } } };
					if (params?.expression?.includes("steps")) return { result: { value: { steps: [{ action: "click", selector: "#go", role: "button", name: "Go" }] } } };
					return { result: { value: "visible" } };
				}
				return {};
			},
		},
		tabs: {
			onRemoved: noopEvent(),
			onUpdated: noopEvent(),
			onCreated: noopEvent(),
			onActivated: noopEvent(),
			async create({ url }) { return { id: 11, windowId: 1, status: "complete", url }; },
			async get(id) { return { id, windowId: 1, status: "complete", url: "https://login.test/" }; },
			async query() { return [{ id: 11, windowId: 1, active: false, url: "https://login.test/" }]; },
			async update() {},
			async group() { return 5; },
			async remove() {},
		},
		windows: { onFocusChanged: noopEvent(), async getLastFocused() { return { id: 1, focused: false }; }, async get() { return { id: 1, focused: false }; } },
		tabGroups: { async update() {}, async query() { return []; }, async get() { return { id: 5 }; } },
		storage: { session: { async get() { return {}; }, async set() {}, async remove() {} } },
		downloads: { onDeterminingFilename: noopEvent(), async search() { return []; }, async cancel() {} },
		alarms: { onAlarm: noopEvent(), async clear() {}, create() {} },
		runtime: { onStartup: noopEvent(), onInstalled: noopEvent(), connectNative: () => port },
		action: { onClicked: noopEvent(), setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
	};
	t.after(() => { delete globalThis.chrome; });
	let source = await readFile(new URL("./chrome-extension/service-worker.js", import.meta.url), "utf8");
	source = source.replace(/from "(\.\/[^"]+)"/gu, (_, path) => `from ${JSON.stringify(new URL(path, new URL("./chrome-extension/", import.meta.url)).href)}`);
	await import(`data:text/javascript;base64,${Buffer.from(source + `\n// ${Math.random()}`).toString("base64")}`);
	const send = (id, operation, payload = {}) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`service-worker ${operation} 响应超时（检查 runRelayRequest / handleOperation 缺失导入）`)), 4_000);
		waiters.set(id, (reply) => { clearTimeout(timer); resolve(reply); });
		onMessage({ schemaVersion: 1, kind: "request", id, sessionId: "e2e-sw", generation: "g1", operation, payload });
	});
	for (let i = 0; i < 20 && onMessage === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(typeof onMessage, "function", "service-worker 必须连接 native port");
	const hello = await send("r1", "hello", { nonce: "n1" });
	assert.equal(hello.ok, true, JSON.stringify(hello));
	const opened = await send("r2", "open", { tabName: "login", url: "https://login.test/" });
	assert.equal(opened.ok, true, JSON.stringify(opened));
	const snap = await send("r3", "snapshot", { tabName: "login" });
	assert.equal(snap.ok, true, JSON.stringify(snap));
	const human = await send("r4", "request_human", { tabName: "login", reason: "login", timeoutMs: 2_000 });
	assert.equal(human.ok, true, JSON.stringify(human));
	assert.equal(human.result.decision, "continue");
	const demo = await send("r5", "devtools", { tabName: "login", devtools: "demonstrate", waitMs: 5_000 });
	assert.equal(demo.ok, true, JSON.stringify(demo));
	assert.equal(demo.result.decision, "continue");
	assert.equal(responses.length >= 5, true);
});
