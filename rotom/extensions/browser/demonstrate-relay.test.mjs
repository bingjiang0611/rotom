// `demonstrate` end to end at the relay and client layers, with fakes.
//
// The recorder itself is covered by `demonstrate.test.mjs`; what matters here is the wait
// (card decision), the cleanup contract, and that a page cannot smuggle a secret or an unknown
// action into the model's step list.
import assert from "node:assert/strict";
import test from "node:test";
import { demonstrateOperationV1 } from "./chrome-extension/relay-demonstrate.js";
import { sanitizeBrowserDemonstrationV1 } from "./demonstration.ts";

function fixture(t, { cardDecision = "continue", steps = [], navigateOnce = false } = {}) {
	const commands = [];
	const listeners = new Set();
	let installations = 0;
	globalThis.chrome = {
		debugger: {
			onEvent: { addListener: (listener) => listeners.add(listener), removeListener: (listener) => listeners.delete(listener) },
			async sendCommand(target, method, params) {
				commands.push({ tabId: target.tabId, method, params });
				if (method === "Page.getFrameTree") return { frameTree: { frame: { id: `f${installations}`, url: "https://shop.test/checkout" } } };
				if (method === "Page.createIsolatedWorld") return { executionContextId: commands.filter((command) => command.method === "Page.createIsolatedWorld").length + 20 };
				if (method !== "Runtime.evaluate") return {};
				const expression = String(params?.expression ?? "");
				if (expression.includes("__rotomDemonstration") && expression.includes("attachShadow") === false && expression.includes("dumpDemonstrationRecorderV1")) return { result: { value: { steps } } };
				if (expression.includes("installDemonstrationRecorderV1")) return { result: { value: true } };
				if (expression.includes("attachShadow")) {
					installations += 1;
					if (navigateOnce && installations === 1) {
						setImmediate(() => { for (const listener of [...listeners]) listener({ tabId: 1 }, "Page.frameNavigated", { frame: { id: "f2" } }); });
						return new Promise(() => {});
					}
					return { result: { value: { decision: cardDecision, at: 1 } } };
				}
				return { result: { value: true } };
			},
		},
	};
	t.after(() => { delete globalThis.chrome; });
	return { commands, listeners };
}

const item = { tabId: 1, documentGeneration: 1, url: "https://shop.test/checkout", ownership: "agent" };
const noAssert = () => undefined;

test("演示结束后返回步骤，并清掉卡片与录制器", async (t) => {
	const steps = [
		{ action: "type", role: "textbox", name: "Email", selector: "#email", value: "a@b", at: 1 },
		{ action: "type", role: "textbox", name: "Email", selector: "#email", value: "a@b.test", count: 2, at: 2 },
		{ action: "click", role: "button", name: "Next", selector: "#next", at: 3 },
	];
	const { commands } = fixture(t, { steps });
	const result = await demonstrateOperationV1({ item, payload: { waitMs: 10_000 }, assertOperation: noAssert });
	assert.equal(result.decision, "continue");
	assert.equal(result.origin, "https://shop.test");
	assert.deepEqual(result.steps.map((step) => [step.action, step.selector, step.value ?? null]), [
		["type", "#email", "a@b.test"],
		["click", "#next", null],
	]);
	const evaluated = commands.filter((command) => command.method === "Runtime.evaluate").map((command) => command.params.expression);
	assert.equal(evaluated.some((expression) => expression.includes("removeHumanCardV1")), true, "卡片必须被移除");
	assert.equal(evaluated.some((expression) => expression.includes("dumpDemonstrationRecorderV1")), true, "录制器必须被 dump 掉");
});

test("取消的演示不返回任何步骤", async (t) => {
	fixture(t, { cardDecision: "cancel", steps: [{ action: "click", selector: "#x", at: 1 }] });
	const result = await demonstrateOperationV1({ item, payload: { waitMs: 5_000 }, assertOperation: noAssert });
	assert.equal(result.decision, "cancel");
	assert.deepEqual(result.steps, [], "取消意味着这次演示作废");
});

test("导航后重新录制，并把导航本身记成一步", async (t) => {
	const steps = [{ action: "click", role: "button", name: "Sign in", selector: "#signin", at: 1 }];
	const { commands } = fixture(t, { steps, navigateOnce: true });
	const result = await demonstrateOperationV1({ item, payload: { waitMs: 15_000 }, assertOperation: noAssert });
	assert.equal(result.installations, 2, "导航后必须重新安装录制器和卡片");
	assert.equal(result.decision, "continue");
	assert.equal(result.steps[0].action, "navigate", "导航本身也是要复现的一步");
	assert.equal(result.steps[0].url, "https://shop.test/checkout");
	assert.equal(result.steps.at(-1).action, "click");
	assert.equal(commands.filter((command) => command.method === "Page.createIsolatedWorld").length, 2);
});

test("非 http(s) 标签直接拒绝，不注入录制器", async (t) => {
	const { commands } = fixture(t);
	await assert.rejects(() => demonstrateOperationV1({ item: { ...item, url: "chrome://settings/" }, payload: {}, assertOperation: noAssert }), /http\(s\)/u);
	assert.equal(commands.length, 0);
});

test("页面送来的步骤逐字段校验：未知动作丢弃，redacted 步骤不留值", () => {
	const demonstration = sanitizeBrowserDemonstrationV1({
		kind: "rotom-browser-demonstration",
		decision: "continue",
		origin: "https://shop.test",
		installations: 2,
		waitedMs: 4_000,
		steps: [
			{ action: "type", selector: "#email", value: "a@b.test", role: "textbox", name: "Email", at: 1 },
			{ action: "type", selector: "#otp", redacted: true, value: "123456", at: 2 },
			{ action: "teleport", selector: "#x" },
			{ action: "navigate", url: "chrome-error://chromewebdata/", at: 3 },
			{ action: "click", selector: "#go", value: "ignored", name: "x".repeat(500), at: 4 },
		],
	});
	assert.equal(demonstration.steps.length, 4, "未知动作必须丢弃");
	assert.deepEqual(demonstration.steps.map((step) => step.action), ["type", "type", "navigate", "click"]);
	assert.equal(demonstration.steps[1].redacted, true);
	assert.equal("value" in demonstration.steps[1], false, "redacted 步骤即使带了 value 也不能留下");
	assert.equal(JSON.stringify(demonstration).includes("123456"), false);
	assert.equal("url" in demonstration.steps[2], false, "非 http(s) 的导航目标不回报");
	assert.equal(demonstration.steps[3].name.length, 80, "名字有长度上限");
	assert.equal(demonstration.steps[3].value, undefined, "click 不带输入值");
	assert.equal(demonstration.truncated, true, "丢弃过步骤就必须标记不完整");
	assert.throws(() => sanitizeBrowserDemonstrationV1({ kind: "rotom-browser-demonstration", decision: "sure" }), /decision 无效/u);
	assert.throws(() => sanitizeBrowserDemonstrationV1({ kind: "rotom-browser-human-intervention", decision: "continue" }), /无效/u);
});

test("步骤数达到上限时标记 truncated，不冒充完整流程", () => {
	const steps = Array.from({ length: 120 }, (_, index) => ({ action: "click", selector: `#b${index}`, at: index + 1 }));
	const demonstration = sanitizeBrowserDemonstrationV1({ kind: "rotom-browser-demonstration", decision: "continue", steps });
	assert.equal(demonstration.steps.length, 100);
	assert.equal(demonstration.truncated, true);
	const short = sanitizeBrowserDemonstrationV1({ kind: "rotom-browser-demonstration", decision: "continue", steps: steps.slice(0, 3) });
	assert.equal(short.truncated, false, "没有越界的列表不算截断");
});