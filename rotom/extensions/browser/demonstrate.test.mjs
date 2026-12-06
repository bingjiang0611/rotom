import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEMONSTRATION_MAX_STEPS_V1,
	DEMONSTRATION_SENSITIVE_PATTERN_V1,
	demonstrationWaitMsV1,
	dumpDemonstrationRecorderExpressionV1,
	dumpDemonstrationRecorderV1,
	installDemonstrationRecorderExpressionV1,
	installDemonstrationRecorderV1,
	mergeDemonstrationStepsV1,
	orderDemonstrationStepsV1,
} from "./chrome-extension/demonstrate.js";

/** Minimal document that records capture-phase listeners the way the recorder uses them. */
function createDocument() {
	const listeners = new Map();
	const document = {
		addEventListener(type, listener, capture) { const list = listeners.get(type) ?? []; list.push({ listener, capture }); listeners.set(type, list); },
		removeEventListener(type, listener) { listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry.listener !== listener)); },
		listenerCount: () => [...listeners.values()].reduce((sum, list) => sum + list.length, 0),
		fire(type, target) { for (const { listener } of listeners.get(type) ?? []) listener({ isTrusted: true, target }); },
	};
	return document;
}

function createElement({ tagName = "div", type = "", value = "", attributes = {}, innerText = "", checked = false } = {}) {
	const element = {
		nodeType: 1,
		tagName: tagName.toUpperCase(),
		type,
		value,
		innerText,
		checked,
		parentElement: null,
		children: [],
		getAttribute: (name) => attributes[name] ?? null,
	};
	Object.defineProperty(element, "id", { get: () => attributes.id ?? "" });
	return element;
}

const withPage = (run) => {
	const document = createDocument();
	const window = {};
	const previous = { document: globalThis.document, window: globalThis.window };
	globalThis.document = document;
	globalThis.window = window;
	try { return run(); }
	finally {
		globalThis.document = previous.document;
		globalThis.window = previous.window;
	}
};

test("录制预算被夹紧，0 不代表已经结束", () => {
	assert.equal(demonstrationWaitMsV1(undefined), 120_000);
	assert.equal(demonstrationWaitMsV1(0), 5_000);
	assert.equal(demonstrationWaitMsV1(30_000), 30_000);
	assert.equal(demonstrationWaitMsV1(10_000_000), 600_000);
	assert.equal(demonstrationWaitMsV1(1.5), 120_000, "非整数退回默认值，不猜");
});

test("密集输入合并成一条 type 步骤，中间夹了别的动作就分开", () => {
	const merged = mergeDemonstrationStepsV1([
		{ action: "type", selector: "#email", value: "a", count: 1, at: 1 },
		{ action: "type", selector: "#email", value: "ab", count: 1, at: 2 },
		{ action: "type", selector: "#email", value: "abc", count: 1, at: 3 },
		{ action: "click", selector: "#next", at: 4 },
		{ action: "type", selector: "#email", value: "z", count: 1, at: 5 },
	]);
	assert.deepEqual(merged.map((step) => [step.action, step.selector, step.value]), [
		["type", "#email", "abc"],
		["click", "#next", undefined],
		["type", "#email", "z"],
	]);
	assert.equal("count" in merged[0], false, "合并后的步骤不把内部计数暴露给模型");
});

test("跨 frame 的步骤按页面侧时间排序", () => {
	const ordered = orderDemonstrationStepsV1([
		{ action: "click", selector: "#b", at: 20 },
		{ action: "type", selector: "#a", at: 10 },
		{ action: "navigate", at: 30 },
	]);
	assert.deepEqual(ordered.map((step) => step.selector ?? "navigate"), ["#a", "#b", "navigate"]);
});

test("敏感字段模式覆盖密码、OTP、2FA、PIN，不算普通文本", () => {
	const pattern = new RegExp(DEMONSTRATION_SENSITIVE_PATTERN_V1, "iu");
	for (const field of ["otp", "totp", "2fa", "mfa", "one-time-code", "one_time_code", "verification-code", "authentication_code", "security-code", "passcode", "pin"])
		assert.equal(pattern.test(field), true, `${field} 必须被识别为敏感字段`);
	for (const field of ["email", "amount", "search", "cardholder", "pinata"])
		assert.equal(pattern.test(field), false, `${field} 不是敏感字段`);
});

test("页面里录一次点击与一次密码输入，只留 redacted 不留明文", () => {
	const steps = withPage(() => {
		installDemonstrationRecorderV1({ sensitivePattern: DEMONSTRATION_SENSITIVE_PATTERN_V1, maxSteps: 10, maxNameChars: 80, maxSelectorChars: 160 });
		const password = createElement({ tagName: "input", type: "password", value: "hunter2", attributes: { name: "password", id: "pw" } });
		const button = createElement({ tagName: "button", innerText: "Sign in", attributes: { id: "go" } });
		globalThis.document.fire("input", password);
		globalThis.document.fire("click", button);
		assert.equal(globalThis.document.listenerCount() >= 3, true);
		return new Function(`return (${dumpDemonstrationRecorderV1.toString()})()`)();
	});
	assert.deepEqual(steps.steps.map((step) => [step.action, step.selector, step.redacted ?? false, step.value ?? null]), [
		["type", "#pw", true, null],
		["click", "#go", false, null],
	]);
	assert.equal(JSON.stringify(steps).includes("hunter2"), false, "明文绝不能出现在结果里");
});

test("输入框合并、checkbox 与 select 记成各自的动作", () => {
	const steps = withPage(() => {
		installDemonstrationRecorderV1({ sensitivePattern: DEMONSTRATION_SENSITIVE_PATTERN_V1, maxSteps: 20, maxNameChars: 80, maxSelectorChars: 160 });
		const email = createElement({ tagName: "input", type: "email", attributes: { name: "email" } });
		email.value = "a";
		globalThis.document.fire("input", email);
		email.value = "ab@test";
		globalThis.document.fire("input", email);
		const agree = createElement({ tagName: "input", type: "checkbox", checked: true, attributes: { name: "agree" } });
		globalThis.document.fire("change", agree);
		const plan = createElement({ tagName: "select", value: "pro", attributes: { name: "plan" } });
		globalThis.document.fire("change", plan);
		const form = createElement({ tagName: "form", attributes: { id: "signup" } });
		globalThis.document.fire("change", form);
		return new Function(`return (${dumpDemonstrationRecorderV1.toString()})()`)();
	});
	assert.deepEqual(steps.steps.map((step) => [step.action, step.selector ?? null, step.value ?? null, step.checked ?? null]), [
		["type", '[name="email"]', "ab@test", null],
		["check", '[name="agree"]', "", true],
		["select", '[name="plan"]', "pro", null],
		["type", "#signup", "", null],
	]);
});

test("截图式 dump 结束后移除监听，页面无法重复录制", () => {
	withPage(() => {
		installDemonstrationRecorderV1({ sensitivePattern: DEMONSTRATION_SENSITIVE_PATTERN_V1, maxSteps: 5, maxNameChars: 80, maxSelectorChars: 160 });
		const first = new Function(`return (${dumpDemonstrationRecorderV1.toString()})()`)();
		assert.deepEqual(first.steps, []);
		assert.equal(globalThis.document.listenerCount(), 0, "dump 之后必须彻底移除监听");
		const second = new Function(`return (${dumpDemonstrationRecorderV1.toString()})()`)();
		assert.deepEqual(second.steps, [], "没有录制时也不报错");
	});
});

test("注入表达式是自包含的，步数上限写死在参数里", () => {
	const expression = installDemonstrationRecorderExpressionV1({ maxSteps: 999 });
	assert.match(expression, new RegExp(`"maxSteps":${DEMONSTRATION_MAX_STEPS_V1}`, "u"));
	assert.equal(/^.*\bimport\b/mu.test(expression), false);
	assert.match(dumpDemonstrationRecorderExpressionV1(), /__rotomDemonstration/u);
});