// Page-context functions are serialized with `.toString()` and evaluated inside Chrome.
// Evaluating them in a clean vm context (no module scope) makes any free reference to a
// module-level helper fail here instead of silently breaking `read_full` live.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { scrollTargetState, scrollTargetTo, scrollableTextTargets } from "./chrome-extension/full-read.js";
import { collectRenderedText } from "./chrome-extension/rendered-text.js";
import { structuredExtract, waitPredicate } from "./chrome-extension/relay-full-read.js";
import { challengeFactsV1 } from "./chrome-extension/challenge-detect.js";
import { collectPageAlerts } from "./chrome-extension/page-alerts.js";
import { readInteractionSensitivity } from "./chrome-extension/sensitive-actions.js";
import { readInteractionTargetState } from "./chrome-extension/interaction-target-state.js";
import { domRelationToHitV1, modalOccluderV1 } from "./chrome-extension/hit-test.js";
import { interactionScrollTarget } from "./chrome-extension/interaction-scroll-target.js";
import { removePasswordManagerOverlaysV1 } from "./chrome-extension/extension-overlay.js";
import { installHumanCardV1, removeHumanCardV1 } from "./chrome-extension/human-card.js";
import { dumpDemonstrationRecorderV1, installDemonstrationRecorderV1 } from "./chrome-extension/demonstrate.js";

/** Evaluate a page function with only the given browser globals; module helpers are absent. */
function isolate(fn, globals = {}) {
	const context = vm.createContext({ ...globals });
	return vm.runInContext(`(${fn.toString()})`, context);
}

test("scrollableTextTargets discovers a scroll container without module scope", () => {
	const view = { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ overflowY: "auto" }) };
	const root = {
		nodeType: 1, tagName: "HTML", clientWidth: 800, clientHeight: 600, scrollHeight: 2000, innerText: "hello",
		parentElement: null, querySelectorAll: () => [],
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }),
	};
	const shadowPanel = {
		nodeType: 1, tagName: "DIV", clientWidth: 400, clientHeight: 200, scrollHeight: 900, innerText: "panel",
		parentElement: null, querySelectorAll: () => [],
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200, right: 400, bottom: 200 }),
	};
	const shadowRoot = { querySelectorAll: () => [shadowPanel] };
	const host = { nodeType: 1, tagName: "DIV", shadowRoot, querySelectorAll: () => [] };
	const doc = {
		scrollingElement: root,
		defaultView: view,
		body: { innerText: "hello" },
		querySelectorAll: (selector) => selector === "*" ? [host] : [],
		elementsFromPoint: () => [root],
	};
	root.ownerDocument = doc;
	const fn = isolate(scrollableTextTargets, { document: doc });
	const targets = fn(doc, 3);
	assert.ok(targets.length >= 1, "must find at least the scrolling element");
	assert.equal(targets.includes(root), true);
});

test("collectRenderedText, scrollTargetState and scrollTargetTo run without module scope", async () => {
	const textNode = { nodeType: 3, nodeValue: "Shadow Secret" };
	const shadowRoot = { nodeType: 11, childNodes: [textNode], querySelectorAll: () => [] };
	const host = { nodeType: 1, tagName: "DIV", shadowRoot, childNodes: [], querySelectorAll: () => [] };
	const body = { nodeType: 1, innerText: "Light Text", childNodes: [host], querySelectorAll: () => [host] };
	const fakeWindow = { document: { body }, frames: [] };
	const rendered = isolate(collectRenderedText, { window: fakeWindow, document: fakeWindow.document });
	const text = rendered(fakeWindow);
	assert.match(text, /Light Text/u);
	assert.match(text, /Shadow Secret/u);

	const view = {
		getComputedStyle: () => ({ display: "block", visibility: "visible", contentVisibility: "visible" }),
		requestAnimationFrame: (callback) => { callback(); return 1; },
	};
	const element = {
		nodeType: 1, clientHeight: 100, scrollTop: 0, scrollHeight: 300, innerText: "Body text",
		childNodes: [], querySelectorAll: () => [],
	};
	const doc = { scrollingElement: element, body: { innerText: "Body text" }, defaultView: view };
	element.ownerDocument = doc;
	const stateFn = isolate(scrollTargetState, { window: view });
	const state = stateFn.call(element);
	assert.equal(state.top, 0);
	assert.equal(state.text, "Body text");
	const toFn = isolate(scrollTargetTo, { window: view });
	assert.equal(await toFn.call(element, 42), 42);
});

test("structuredExtract and waitPredicate run without module scope", () => {
	const queried = [];
	const element = { getBoundingClientRect: () => ({ width: 10, height: 10 }) };
	const doc = {
		querySelector: () => null,
		querySelectorAll: (selector) => { queried.push(selector); return selector === "#x" ? [element] : []; },
		body: { innerText: "Hello world" },
		readyState: "complete",
	};
	const extract = isolate(structuredExtract, { document: doc });
	for (const kind of ["table", "links", "forms", "list"]) assert.equal(extract(kind, null).length, 0);
	const wait = isolate(waitPredicate, { document: doc, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) });
	assert.equal(wait({ state: "ready", selector: null, text: null }), true);
	assert.equal(wait({ state: "visible", selector: "#x", text: null }), true);
	assert.equal(wait({ state: "hidden", selector: "#missing", text: null }), true);
	assert.equal(wait({ state: "text", selector: null, text: "hello" }), true);
	assert.equal(wait({ state: "gone", selector: null, text: "bye" }), true);
});

test("challenge, alert, sensitivity and target-state probes run without module scope", () => {
	const doc = {
		body: { innerText: "Hello" }, title: "T", readyState: "complete",
		querySelectorAll: () => [], querySelector: () => null,
	};
	const challenge = isolate(challengeFactsV1, { document: doc, location: { href: "https://example.test/" } });
	assert.equal(challenge().url, "https://example.test/");

	const fakeWindow = { document: doc, frames: [] };
	const alerts = isolate(collectPageAlerts, { window: fakeWindow });
	assert.equal(alerts(fakeWindow).length, 0);

	const sensitivity = isolate(readInteractionSensitivity, {});
	const field = { getAttribute: (name) => name === "aria-label" ? "Card" : null, innerText: "", value: "", closest: () => null };
	const sensitivityResult = sensitivity.call(field);
	assert.equal(sensitivityResult.name, "Card");
	assert.equal(sensitivityResult.creditCardForm, false);

	const targetState = isolate(readInteractionTargetState, {});
	const control = { getAttribute: () => null, value: "abc", validationMessage: "", ownerDocument: { activeElement: null }, isConnected: true };
	assert.equal(targetState.call(control).valueLength, 3);
});

test("hit-test probes and interactionScrollTarget run without module scope", () => {
	const relation = isolate(domRelationToHitV1, {});
	const parent = { parentNode: null };
	const child = { parentNode: parent };
	assert.equal(relation.call(parent, child), "descendant");
	assert.equal(relation.call(child, parent), "ancestor");
	assert.equal(relation.call(child, child), "self");
	const occluder = isolate(modalOccluderV1, {});
	assert.equal(occluder({ role: "dialog" }), true);
	assert.equal(occluder({ role: "generic" }), false);

	const scrollEl = {
		nodeType: 1, tagName: "DIV", scrollHeight: 500, clientHeight: 100, parentElement: null,
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
		contains: () => true, getRootNode: () => null,
	};
	const doc = {
		nodeType: 9, elementFromPoint: () => scrollEl, body: { nodeType: 1, parentElement: null },
		documentElement: scrollEl, scrollingElement: scrollEl,
		defaultView: { innerWidth: 800, innerHeight: 600, getComputedStyle: () => ({ overflowY: "auto" }) },
	};
	scrollEl.ownerDocument = doc;
	assert.equal(isolate(interactionScrollTarget, {}).call(doc), scrollEl);
});

test("human card and overlay cleanup page functions run without module scope", async () => {
	const makeNode = () => {
		const node = {
			style: { setProperty() {}, getPropertyValue: () => "", getPropertyPriority: () => "" },
			setAttribute() {}, append() {}, remove() {}, addEventListener() {},
			getBoundingClientRect: () => ({ width: 0, height: 0 }), isConnected: true, parentNode: null,
		};
		node.attachShadow = () => ({ append() {} });
		return node;
	};
	const doc = {
		getElementById: () => null,
		createElement: makeNode,
		body: { append() {} },
		documentElement: { append() {} },
		querySelector: () => null,
		querySelectorAll: () => [],
		elementFromPoint: () => null,
	};
	class FakeMutationObserver { observe() {} disconnect() {} }
	const context = {
		document: doc, MutationObserver: FakeMutationObserver,
		getComputedStyle: () => ({ opacity: "1", visibility: "visible", display: "block" }),
		setTimeout, clearTimeout,
	};
	const install = isolate(installHumanCardV1, context);
	const remove = isolate(removeHumanCardV1, context);
	const styles = { host: [], card: [], title: [], body: [], origin: [], actions: [], button: [], primary: [] };
	const pending = install({ hostId: "h", styles, title: "t", reason: "r", origin: "o", acceptLabel: "a", cancelLabel: "c", armDelayMs: 1, maxRemounts: 1, minimumTargetPx: 10, waitMs: 5 });
	assert.equal(remove("h"), true);
	const outcome = await pending;
	assert.equal(outcome.decision, "timeout");

	const cleanup = isolate(removePasswordManagerOverlaysV1, { document: doc });
	assert.equal(cleanup(["a".repeat(32)]).length, 0);
});

test("demonstration recorder page functions run without module scope", () => {
	const document = {
		addEventListener() {}, removeEventListener() {},
	};
	const window = {};
	const install = isolate(installDemonstrationRecorderV1, { document, window });
	const dump = isolate(dumpDemonstrationRecorderV1, { document, window });
	assert.equal(install({ sensitivePattern: "password", maxSteps: 5, maxNameChars: 40, maxSelectorChars: 80 }), true);
	assert.equal(dump().steps.length, 0);
});
