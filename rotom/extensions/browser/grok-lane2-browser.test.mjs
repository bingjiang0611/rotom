import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { batchStepOutcomeV1 } from "./batch-actions.ts";
import { createNetworkCaptureV1 } from "./chrome-extension/network-buffer.js";
import { evaluateIsolatedV1, isIsolatedWorldDestroyedV1, sanitizeExtractDataV1 } from "./chrome-extension/full-read.js";
import { structuredExtract, waitPredicate } from "./chrome-extension/relay-full-read.js";
import { handleOpenOperationV1, planReclaimedTabsForOpenV1 } from "./chrome-extension/relay-op-session.js";
import { networkBodyEntryOriginV1, networkBodyEntryOriginsV1 } from "./chrome-extension/relay-op-devtools.js";
import { createSessionState, sessionStates } from "./chrome-extension/relay-state.js";

const isolate = (fn, globals = {}) => vm.runInContext(`(${fn.toString()})`, vm.createContext({ ...globals }));

test("#1 network capture keeps redirect chains and checks both ends of the origin", () => {
	const capture = createNetworkCaptureV1();
	capture.started(1, { requestId: "r1", url: "https://first.test/start", method: "GET", resourceType: "XHR", at: 1 });
	capture.started(1, { requestId: "r1", url: "https://second.test/final", method: "GET", resourceType: "XHR", at: 2 });
	capture.responded(1, { requestId: "r1", url: "https://second.test/final", status: 200, mimeType: "application/json" });
	const entries = capture.read(1, {}).entries;
	assert.equal(entries.length, 1, "redirect hops update one entry instead of leaving the first hop findable");
	assert.equal(entries[0].initialUrl, "https://first.test/start");
	assert.equal(entries[0].url, "https://second.test/final");
	assert.equal(entries[0].responseUrl, "https://second.test/final");
	assert.equal(entries[0].redirected, true);
	assert.equal(networkBodyEntryOriginV1("https://first.test/x", undefined).policy, false, "missing allowedOrigins is needs-approval, not fail-open");
	assert.equal(networkBodyEntryOriginsV1(entries[0], ["https://first.test"]).ok, false);
	assert.equal(networkBodyEntryOriginsV1(entries[0], ["https://second.test"]).ok, false);
	assert.equal(networkBodyEntryOriginsV1(entries[0], ["https://first.test", "https://second.test"]).ok, true);
	const unknownFinal = networkBodyEntryOriginsV1({ url: "https://first.test/x" }, ["https://first.test"]);
	assert.equal(unknownFinal.ok, false);
	assert.equal(unknownFinal.policy, true, "unknown final response URL fails closed");
	const mismatched = networkBodyEntryOriginsV1({ url: "https://first.test/x", responseUrl: "https://third.test/body" }, ["https://first.test", "https://second.test"]);
	assert.equal(mismatched.ok, false);
});

test("#2 first-step navigation stops the batch before a following ref-less action", () => {
	const base = { kind: "browser-interaction-result", acknowledged: true, effect: {}, readback: { tabId: 7, documentGeneration: 4 } };
	assert.deepEqual(batchStepOutcomeV1({ ...base, aftermath: { navigated: true } }, {}), { stop: true, reason: "navigation" });
	assert.deepEqual(batchStepOutcomeV1({ ...base, diff: { documentStatus: { navigated: true } } }, {}), { stop: true, reason: "navigation" });
	assert.deepEqual(batchStepOutcomeV1({ ...base, aftermath: { navigated: false }, diff: { documentStatus: { navigated: false } } }, {}), { stop: false, tabId: 7, documentGeneration: 4 });
	assert.deepEqual(batchStepOutcomeV1({ ...base, aftermath: { navigated: false } }, { tabId: 7, documentGeneration: 3 }), { stop: true, reason: "navigation" }, "a seeded open-step generation catches navigation without aftermath flags");
});

test("#5 failed open never closes the idle tab planned for reclaim", async () => {
	const previous = globalThis.chrome;
	const state = createSessionState("lane2-open");
	state.generation = 1;
	state.epoch = 1;
	state.tabQuotas = { maxAgents: 8, maxTabsPerAgent: 1, maxTabs: 24, maxTabsPerOrigin: 2 };
	state.tabsByName.set("idle", { tabId: 5, documentGeneration: 1, url: "https://example.test/a", status: "complete", ownership: "agent", lastUsedAt: 1 });
	sessionStates.set(state.sessionId, state);
	let removed = 0;
	try {
		assert.deepEqual(planReclaimedTabsForOpenV1(state, "https://example.test"), ["idle"]);
		assert.equal(state.tabsByName.has("idle"), true, "planning does not close anything");
		globalThis.chrome = {
			debugger: {}, windows: {}, tabGroups: {}, downloads: {},
			tabs: {
				create: async () => { throw new Error("create failed"); },
				remove: async () => { removed += 1; },
			},
		};
		await assert.rejects(() => handleOpenOperationV1(state, { tabName: "fresh", url: "https://example.test/b" }, () => undefined, 1, Date.now()), /create failed/u);
		assert.equal(state.tabsByName.has("idle"), true, "the old idle tab survives a failed create");
		assert.equal(removed, 0, "no tab removal happened before create succeeded");
	} finally {
		sessionStates.delete(state.sessionId);
		globalThis.chrome = previous;
	}
});

test("#6 extract and wait_for traverse open shadow roots and same-origin iframes", () => {
	const makeField = (type, name, value, autocomplete) => ({
		tagName: "INPUT", type, name, id: name, value, labels: [],
		getAttribute: (attribute) => attribute === "autocomplete" ? autocomplete : null,
	});
	const email = makeField("text", "email", "a@example.test", "email");
	const card = makeField("text", "cardnumber", "4111111111111111", "");
	const ccCsc = makeField("text", "security", "123", "cc-csc");
	const form = {
		tagName: "FORM", action: "https://example.test/post", method: "post",
		querySelectorAll: (selector) => selector === "*" ? [email, card, ccCsc] : selector === "input,select,textarea,button" ? [email, card, ccCsc] : [],
	};
	const shadowRoot = {
		querySelectorAll: (selector) => selector === "form" ? [form] : selector === "#shadow-btn" ? [{ getBoundingClientRect: () => ({ width: 20, height: 10 }) }] : [],
	};
	const shadowHost = { shadowRoot, querySelectorAll: () => [] };
	const iframeDoc = {
		querySelectorAll: (selector) => selector === "#frame-box" ? [{ getBoundingClientRect: () => ({ width: 30, height: 10 }) }] : selector === "*" ? [] : [],
		body: { innerText: "Frame text" },
		readyState: "complete",
	};
	const iframe = { contentDocument: iframeDoc, querySelectorAll: () => [] };
	const doc = {
		querySelectorAll: (selector) => selector === "*" ? [shadowHost, iframe] : selector === "iframe,frame" ? [iframe] : [],
		body: { innerText: "Light text" },
		readyState: "complete",
	};
	const extract = isolate(structuredExtract, { document: doc });
	const forms = extract("forms", null);
	assert.equal(forms.length, 1, "shadow-hosted form is extracted");
	assert.equal(forms[0].fields[0].value, "a@example.test");
	assert.equal(forms[0].fields[1].value, undefined, "cardnumber value is omitted in-page");
	assert.equal(forms[0].fields[2].value, undefined, "cc-csc value is omitted in-page");
	const wait = isolate(waitPredicate, { document: doc, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) });
	assert.equal(wait({ state: "visible", selector: "#shadow-btn", text: null }), true);
	assert.equal(wait({ state: "visible", selector: "#frame-box", text: null }), true);
	assert.equal(wait({ state: "text", selector: null, text: "frame text" }), true);
	assert.equal(wait({ state: "hidden", selector: "#missing", text: null }), true);
});

test("#7 form extraction masks card/SSN/password-manager autocomplete fields in Node sanitizer", () => {
	const sanitized = sanitizeExtractDataV1("forms", [{
		action: "https://example.test/post",
		fields: [
			{ tag: "input", type: "text", name: "card-number", value: "4111111111111111" },
			{ tag: "input", type: "text", name: "pan", value: "4111" },
			{ tag: "input", type: "text", name: "user_ssn", value: "123-45-6789" },
			{ tag: "input", type: "text", name: "notes", autocomplete: "cc-number", value: "4111" },
			{ tag: "input", type: "text", name: "code", autocomplete: "one-time-code", value: "123456" },
			{ tag: "input", type: "password", name: "login", autocomplete: "new-password", value: "x" },
			{ tag: "input", type: "email", name: "email", autocomplete: "email", value: "a@example.test" },
		],
	}]);
	const values = sanitized.data[0].fields.map((field) => field.value);
	assert.deepEqual(values, [undefined, undefined, undefined, undefined, undefined, undefined, "a@example.test"]);
});

test("#9 invalid selectors fail once and only destroyed worlds mint a new isolated world", async () => {
	const seen = { creates: 0, evaluates: 0 };
	const chrome = {
		debugger: {
			sendCommand: async (_debuggee, method) => {
				if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
				if (method === "Page.createIsolatedWorld") { seen.creates += 1; return { executionContextId: seen.creates }; }
				if (method === "Runtime.evaluate") {
					seen.evaluates += 1;
					return { exceptionDetails: { text: "Uncaught", exception: { description: "SyntaxError: '#bad' is not a valid selector" } } };
				}
				return {};
			},
		},
	};
	const state = {};
	const evaluated = await evaluateIsolatedV1(chrome, {}, "expr", 1000, () => undefined, state, "lane2");
	assert.equal(seen.creates, 1);
	assert.equal(seen.evaluates, 1, "syntax error is not retried");
	assert.equal(isIsolatedWorldDestroyedV1(evaluated), false);
	const destroyed = { ok: true, value: { exceptionDetails: { text: "Execution context was destroyed." } } };
	assert.equal(isIsolatedWorldDestroyedV1(destroyed), true);
	let evaluates = 0;
	const retryChrome = {
		debugger: {
			sendCommand: async (_debuggee, method) => {
				if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f1" } } };
				if (method === "Page.createIsolatedWorld") { evaluates += 1; return { executionContextId: evaluates }; }
				if (method === "Runtime.evaluate") {
					evaluates += 1;
					return evaluates === 2 ? destroyed.value : { result: { value: true } };
				}
				return {};
			},
		},
	};
	const retryState = {};
	const retried = await evaluateIsolatedV1(retryChrome, {}, "expr", 1000, () => undefined, retryState, "lane2");
	assert.equal(retried.ok, true);
	assert.equal(retried.value?.result?.value, true);
	const invalidWait = isolate(waitPredicate, { document: { querySelectorAll: () => { throw new Error("SyntaxError"); } }, getComputedStyle: () => ({ display: "block" }) });
	assert.throws(() => invalidWait({ state: "visible", selector: "###", text: null }), /invalid selector/u);
});
