// Lifecycle evidence: attach/full-read retirement, rollback of the exact resource,
// swallowed query errors and stale scroll restoration.
import assert from "node:assert/strict";
import test from "node:test";
import { createOperationGuard } from "./chrome-extension/operation-guard.js";
import { collectListedOwnedTabs } from "./chrome-extension/tab-list-status.js";
import { worker, deferred } from "./owner-fixture.mjs";

test("Chrome attach: retire between commands; late catch cannot detach a replacement", { timeout: 5000 }, async (t) => {
	const { mod, calls, entered, release } = await worker(t, "Page.enable");
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" };
	const old = createOperationGuard(state, 0);
	const item = { tabId: 1, attached: false };
	const pending = mod.attach(item, old.assert);
	const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise;
	old.invalidate();
	item.attached = true; item.targetId = "replacement";
	release.resolve({});
	await rejected;
	assert.deepEqual(calls, ["Page.enable"]);
	assert.equal(item.targetId, "replacement");
});

test("Chrome full-read: retire during read; neither restoration nor object cleanup dispatches late", { timeout: 5000 }, async (t) => {
	const { mod, calls, entered, release } = await worker(t, "Runtime.evaluate");
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" };
	const old = createOperationGuard(state, 0);
	const pending = mod.fullRenderedTextSource({ tabId: 1 }, "r", 60, old.assert);
	const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise;
	old.invalidate();
	release.resolve({ result: { objectId: "late-object" } });
	await rejected;
	assert.deepEqual(calls, ["Runtime.evaluate"]);
});

test("full-read focus emulation cannot disable a replacement after owner loss", { timeout: 5000 }, async (t) => {
	const { mod, api, calls, entered, release } = await worker(t, "Runtime.evaluate");
	api.debugger.getTargets = async () => [{ tabId: 1, id: "target", type: "page", attached: true }];
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" }; const guard = createOperationGuard(state, 0);
	const pending = mod.fullObservation("fixture", { tabId: 1, targetId: "target", attached: true }, guard.assert);
	const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise; guard.invalidate(); release.resolve({ result: { objectId: "late-object" } }); await rejected;
	assert.deepEqual(calls, ["Page.setWebLifecycleState", "Emulation.setFocusEmulationEnabled", "Runtime.evaluate"], "no late focus disable, restoration or object cleanup");
});

test("Chrome rollback checks the exact resource, not reused name or numeric tab ID", async (t) => {
	const { mod, calls } = await worker(t);
	const old = { tabId: 1, ownership: "agent" };
	const replacement = { tabId: 1, ownership: "claimed" };
	const state = { tabsByName: new Map([["docs", replacement]]) };
	await mod.closeOwnedIdentity(state, "docs", 1, old, () => {});
	assert.equal(state.tabsByName.get("docs"), replacement);
	assert.deepEqual(calls, []);
});

test("Chrome tabs: swallowed query errors must not publish stale detached state", { timeout: 5000 }, async () => {
	const entered = deferred(); const release = deferred();
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" };
	const guard = createOperationGuard(state, 0);
	const item = { tabId: 1, targetId: "old", attached: true };
	const pending = collectListedOwnedTabs({ entries: [["docs", item]], assertOperation: guard.assert, getTargets: async () => [], getTab: async () => { entered.resolve(); return release.promise; }, normalizeUrl: (value) => value });
	const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise; guard.invalidate(); release.reject(new Error("query unavailable"));
	await rejected;
	assert.equal(item.attached, true);
});

test("Chrome mouse sequence stops before the next dispatch after retirement", { timeout: 5000 }, async (t) => {
	const { mod, api, calls, entered, release } = await worker(t, "Input.dispatchMouseEvent");
	const send = api.debugger.sendCommand;
	api.debugger.sendCommand = (target, method, parameters) => {
		if (method === "Page.getLayoutMetrics") return Promise.resolve({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
		if (method === "DOM.getBoxModel") return Promise.resolve({ model: { border: [10, 10, 40, 10, 40, 40, 10, 40] } });
		return send(target, method, parameters);
	};
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" }; const guard = createOperationGuard(state, 0);
	const item = { tabId: 1, targetId: "target", documentGeneration: 1, lastObservationNodes: [{ ref: "ax_1_1", role: "button", name: "fixture", states: [] }] };
	const pending = mod.performInteraction("docs", item, { actionId: "x", action: "click", targetRef: "ax_1_1" }, guard.assert);
	const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise; guard.invalidate(); release.resolve({}); await rejected;
	assert.equal(calls.filter((method) => method === "Input.dispatchMouseEvent").length, 1, "no press/release after the old move completes");
});

test("retiring tab reservation prevents another session claiming it during cleanup", { timeout: 5000 }, async (t) => {
	const { mod, api } = await worker(t); const entered = deferred(), release = deferred();
	api.debugger.detach = async () => { entered.resolve(); await release.promise; };
	const state = { tabsByName: new Map([["docs", { tabId: 1, ownership: "agent" }]]), retiredTabNames: new Map() };
	const closing = mod.closeOwned(state, "docs", () => {}); await entered.promise;
	// Probe dispatch rather than the private Set: any equivalent exclusion design can pass.
	api.tabs.get = async () => { throw new Error("claim reached Chrome"); };
	const claim = () => mod.handleOperation({ tabsByName: new Map() }, "claim", { tabName: "new", tabId: 1 }, 0, () => {});
	try { await assert.rejects(claim(), /already owned/u); }
	finally { release.resolve(); await closing; }
	await assert.rejects(claim(), /claim reached Chrome/u);
});

test("full-read never restores old scroll position after the in-flight scroll loses ownership", { timeout: 5000 }, async (t) => {
	const { mod, api } = await worker(t); const entered = deferred(), release = deferred(); const scrolls = [], cleanup = [];
	api.debugger.sendCommand = async (_debuggee, method, params) => {
		if (method === "Runtime.evaluate") return { result: { objectId: "targets" } };
		if (method === "Runtime.releaseObjectGroup") { cleanup.push(method); return {}; }
		if (params.functionDeclaration.includes("length:this.length")) return { result: { value: { length: 1, truncated: false } } };
		if (params.objectId === "targets") return { result: { objectId: "scroll-target" } };
		if (params.arguments) { scrolls.push(params.arguments[0].value); entered.resolve(); return release.promise; }
		return { result: { value: { top: 120, clientHeight: 100, scrollHeight: 500, text: "fixture" } } };
	};
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" }; const guard = createOperationGuard(state, 0);
	const pending = mod.fullRenderedTextSource({ tabId: 1 }, "r", 60, guard.assert); const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise; guard.invalidate(); release.resolve({}); await rejected;
	assert.deepEqual(scrolls, [0], "no second scroll or restore to original top=120"); assert.deepEqual(cleanup, []);
});

for (const scenario of ["normal", "initial-position-refused", "nonoverlapping-jump", "restore-failed", "background-emulated", "renderer-never-settles"]) test(`real full-read loop start, overlap and restoration evidence: ${scenario}`, { timeout: 10_000 }, async (t) => {
	const { mod, api } = await worker(t);
	let focus = false, renderedText = "";
	const focusCommands = [];
	const document = { scrollingElement: null, defaultView: { requestAnimationFrame(callback) {
		if (scenario === "renderer-never-settles" || scenario === "background-emulated" && !focus) return;
		setImmediate(() => { render(); callback(); });
	} } };
	const scroller = { ownerDocument: document, scrollTop: 48, clientHeight: 120, scrollHeight: 1920, get innerText() { return renderedText; } };
	function render() {
		const start = Math.floor(scroller.scrollTop / 24);
		renderedText = Array.from({ length: 5 }, (_, i) => `Fixture row ${String(start + i + 1).padStart(4, "0")}`).join("\n");
	}
	render();
	const targets = Object.assign([scroller], { truncated: false });
	api.debugger.getTargets = async () => [{ tabId: 1, id: "target", type: "page", attached: true }];
	api.debugger.sendCommand = async (_debuggee, method, params) => {
		if (method === "Runtime.evaluate") return { result: { objectId: "targets" } };
		if (method === "Runtime.releaseObjectGroup") return {};
		if (method === "Emulation.setFocusEmulationEnabled") { focus = params.enabled; focusCommands.push(focus); return {}; }
		assert.equal(method, "Runtime.callFunctionOn", "full-read must not select or focus the tab/window");
		const target = params.objectId === "targets" ? targets : scroller;
		const requested = params.arguments?.[0]?.value;
		if (target === scroller && requested !== undefined) {
			if (scenario === "initial-position-refused" && requested === 0 || scenario === "restore-failed" && requested === 48) return { result: { value: scroller.scrollTop } };
			if (scenario === "nonoverlapping-jump" && requested > 0 && scroller.scrollTop === 0) { scroller.scrollTop = requested + scroller.clientHeight; return { result: { value: scroller.scrollTop } }; }
		}
		let result = Function(`return (${params.functionDeclaration})`)().apply(target, (params.arguments ?? []).map((arg) => arg.value));
		if (result instanceof Promise) { assert.equal(params.awaitPromise, true); result = await result; }
		return params.returnByValue ? { result: { value: result } } : { result: { objectId: "scroller" } };
	};
	const result = scenario === "background-emulated"
		? await mod.fullObservation("fixture", { tabId: 1, targetId: "target", attached: true, documentGeneration: 1, url: "https://example.test/" }, () => {})
		: await mod.fullRenderedTextSource({ tabId: 1 }, "r", 60, () => {});
	assert.equal(result.endReached ?? result.contentComplete, scenario === "normal" || scenario === "background-emulated"); assert.equal(result.truncated, false);
	if (scenario === "normal" || scenario === "restore-failed" || scenario === "background-emulated") {
		assert.equal(result.scrolledContainers, 1);
		const text = result.text ?? result.nodes.map((node) => node.name).join("");
		const rows = [...text.matchAll(/Fixture row (\d{4})/gu)].map((match) => Number(match[1]));
		assert.deepEqual(rows, Array.from({ length: 80 }, (_, index) => index + 1));
	}
	assert.equal(scroller.scrollTop === 48, scenario !== "restore-failed");
	if (scenario === "background-emulated") assert.deepEqual(focusCommands, [true, false]);
	if (scenario === "renderer-never-settles") assert.equal(result.scanSteps, 0);
});
