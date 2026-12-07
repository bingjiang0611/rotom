// The card's own behaviour, driven against a minimal DOM instead of asserted as text.
//
// These cases exist because both bugs they cover were invisible to a text contract: a busy
// page mutates unrelated DOM hundreds of times a second, and a strict `style-src` drops the
// `<style>` node. The first version of the card died on the former and became unclickable on
// the latter, so the tests here run the real `installHumanCardV1` against a fake document.
import assert from "node:assert/strict";
import test from "node:test";
import { HUMAN_CARD_HOST_ID_V1, HUMAN_CARD_MIN_TARGET_PX_V1, HUMAN_CARD_STYLES_V1, installHumanCardV1 } from "./chrome-extension/human-card.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Roots a node must reach to count as connected; a detached tree is not. */
const CONNECTED_ROOTS = new WeakSet();

/** Minimal element: id, inline style with priority, children, listeners, shadow root. */
function createElement(tagName) {
	const store = new Map();
	const element = {
		tagName: tagName.toUpperCase(),
		children: [],
		parentNode: null,
		textContent: "",
		attributes: new Map(),
		listeners: new Map(),
		style: {
			// Chromium splits the `all` shorthand once any longhand is set after it, so
			// `getPropertyValue("all")` returns "". Emulate that so shorthand drift fails L1.
			setProperty(property, value, priority = "") {
				if (property !== "all" && store.has("all")) store.delete("all");
				store.set(property, { value, priority });
			},
			getPropertyValue(property) { return store.get(property)?.value ?? ""; },
			getPropertyPriority(property) { return store.get(property)?.priority ?? ""; },
		},
		append(...nodes) { for (const node of nodes) element.appendChild(node); },
		appendChild(node) { node.parentNode?.remove?.(node); node.parentNode = element; element.children.push(node); return node; },
		remove(child) {
			if (child === undefined) { element.parentNode?.remove(element); return; }
			element.children = element.children.filter((candidate) => candidate !== child);
			if (child.parentNode === element) child.parentNode = null;
		},
		setAttribute(name, value) { element.attributes.set(name, value); },
		addEventListener(type, listener) { const list = element.listeners.get(type) ?? []; list.push(listener); element.listeners.set(type, list); },
		getBoundingClientRect() { return { left: 100, top: 100, width: 120, height: 32 }; },
		attachShadow({ mode }) {
			assert.equal(mode, "closed", "卡片必须在 closed shadow root 里");
			element.shadowRoot = createElement("#shadow-root");
			return element.shadowRoot;
		},
		contains(other) {
			for (let node = other; node; node = node.parentNode) if (node === element) return true;
			return false;
		},
	};
	Object.defineProperty(element, "id", { get: () => element.attributes.get("id") ?? "", set: (value) => element.attributes.set("id", value) });
	Object.defineProperty(element, "isConnected", {
		get: () => {
			let top = element;
			while (top.parentNode) top = top.parentNode;
			return CONNECTED_ROOTS.has(top);
		},
	});
	return element;
}

function createDom() {
	const documentElement = createElement("html");
	const body = createElement("body");
	documentElement.appendChild(body);
	const created = [];
	const observers = [];
	class FakeMutationObserver {
		constructor(callback) { this.callback = callback; this.observing = false; observers.push(this); }
		observe() { this.observing = true; }
		disconnect() { this.observing = false; }
		fire() { if (this.observing) this.callback([], this); }
	}
	const walk = (node, visit) => { visit(node); for (const child of node.children) walk(child, visit); };
	const document = {
		documentElement,
		body,
		createElement(tagName) { const element = createElement(tagName); created.push(element); return element; },
		getElementById(id) {
			let found;
			walk(documentElement, (node) => { if (!found && node.id === id) found = node; });
			return found;
		},
		querySelector(selector) { return selector === ":modal" ? null : null; },
		elementFromPoint() { return document.getElementById(HUMAN_CARD_HOST_ID_V1) ?? null; },
	};
	CONNECTED_ROOTS.add(documentElement);
	// The observer callback runs long after `install` returns, so the fake globals stay in
	// place for the whole test and the timer/observer cleanup order stays honest.
	const globals = {
		document,
		MutationObserver: FakeMutationObserver,
		getComputedStyle: (element) => ({ opacity: element.style.getPropertyValue("opacity") || "1", visibility: element.style.getPropertyValue("visibility") || "visible", display: element.style.getPropertyValue("display") || "block" }),
	};
	const install = (options) => installHumanCardV1(options);
	return { document, documentElement, body, created, observers, install, globals };
}

function useDom(t) {
	const dom = createDom();
	const names = Object.keys(dom.globals);
	const previous = names.map((name) => globalThis[name]);
	for (const name of names) globalThis[name] = dom.globals[name];
	t.after(() => names.forEach((name, index) => { globalThis[name] = previous[index]; }));
	return dom;
}

const optionsFor = (overrides = {}) => ({
	hostId: HUMAN_CARD_HOST_ID_V1,
	styles: HUMAN_CARD_STYLES_V1,
	title: "Rotom 需要你的操作",
	reason: "确认支付",
	origin: "https://shop.test",
	acceptLabel: "Continue",
	cancelLabel: "Cancel",
	armDelayMs: 0,
	maxRemounts: 3,
	minimumTargetPx: HUMAN_CARD_MIN_TARGET_PX_V1,
	waitMs: 30_000,
	...overrides,
});

test("样式全部是内联 !important，没有 <style> 节点也没有 class", async (t) => {
	const dom = useDom(t);
	dom.install(optionsFor());
	const host = dom.document.getElementById(HUMAN_CARD_HOST_ID_V1);
	assert.ok(host);
	assert.equal(host.style.getPropertyValue("z-index"), "2147483647");
	assert.equal(host.style.getPropertyPriority("z-index"), "important");
	assert.equal(host.style.getPropertyValue("position"), "fixed");
	assert.equal(host.style.getPropertyPriority("position"), "important");
	assert.equal(dom.created.filter((element) => element.tagName === "STYLE").length, 0, "严格 style-src 下 <style> 会被丢弃，卡片必须自带内联样式");
	const buttons = host.shadowRoot.children[0].children.flatMap((child) => child.children ?? []).filter((child) => child.tagName === "BUTTON");
	assert.deepEqual(buttons.map((button) => button.attributes.get("data-decision")), ["continue", "cancel"]);
	for (const button of buttons) {
		assert.equal(button.style.getPropertyPriority("min-height"), "important");
		assert.equal(Number.parseInt(button.style.getPropertyValue("min-height"), 10) >= HUMAN_CARD_MIN_TARGET_PX_V1, true, "按钮高度必须达到命中判定的下限");
	}
});

test("页面高频无关 DOM 变动不会取消卡片，只有真正移除或篡改样式才重挂", async (t) => {
	const dom = useDom(t);
	let settled;
	const pending = dom.install(optionsFor()).then((value) => { settled = value; return value; });
	const host = dom.document.getElementById(HUMAN_CARD_HOST_ID_V1);
	const observer = dom.observers.at(-1);
	assert.ok(observer?.observing);
	// 现代页面每秒会改几十上百次：这些都不该被当成篡改
	for (let index = 0; index < 200; index += 1) {
		const note = dom.document.createElement("div");
		dom.body.appendChild(note);
		observer.fire();
	}
	await tick();
	assert.equal(settled, undefined, "无关变动不能结束等待");
	assert.equal(host.isConnected, true, "无关变动不能让卡片消失");
	// 真正被移除：补挂回来
	host.remove();
	observer.fire();
	await tick();
	assert.equal(host.isConnected, true, "被移除后必须补挂");
	assert.equal(settled, undefined);
	// 样式被页面篡改：恢复成我们的值
	host.style.setProperty("z-index", "-1", "important");
	observer.fire();
	assert.equal(host.style.getPropertyValue("z-index"), "2147483647", "被改的定位样式必须恢复");
	assert.equal(settled, undefined);
	// 连续篡改超过上限才放弃，并按 cancel 收场
	for (let index = 0; index < 4; index += 1) {
		host.remove();
		observer.fire();
	}
	await pending;
	assert.equal(settled?.decision, "cancel", "反复篡改才结束等待，且结论是 cancel");
	assert.equal(observer.observing, false, "结束后必须断开 observer");
});

test("卡片超时返回 timeout 并移除自己，不留残留在页面", async (t) => {
	const dom = useDom(t);
	const value = await dom.install(optionsFor({ waitMs: 20 }));
	assert.equal(value.decision, "timeout");
	assert.equal(dom.document.getElementById(HUMAN_CARD_HOST_ID_V1), undefined, "超时后页面不能留下卡片");
});