// The operation dispatcher must route `extract` and `wait_for` to their handlers.
// A missing import previously turned both into `ReferenceError` on every call.
import assert from "node:assert/strict";
import test from "node:test";
import { worker } from "./owner-fixture.mjs";

test("handleOperation dispatches extract to the isolated-page extractor", async (t) => {
	const { mod, api } = await worker(t);
	const evaluated = [];
	api.debugger.sendCommand = async (_target, method, params) => {
		if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
		if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
		if (method === "Runtime.evaluate") {
			evaluated.push(params);
			return { result: { value: [{ text: "Example", href: "https://example.test/" }] } };
		}
		return {};
	};
	const state = { tabsByName: new Map([["docs", { tabId: 1, targetId: "target", documentGeneration: 1, url: "https://example.test/" }]]) };
	const result = await mod.handleOperation(state, "extract", { tabName: "docs", extract: "links" }, 0);
	assert.equal(result.kind, "rotom-browser-extract");
	assert.equal(result.extract, "links");
	assert.deepEqual(result.data, [{ text: "Example", href: "https://example.test/" }]);
	assert.equal(evaluated.length, 1);
	assert.match(evaluated[0].expression, /structuredExtract/u);
});

test("handleOperation dispatches wait_for to the isolated-page predicate", async (t) => {
	const { mod, api } = await worker(t);
	const evaluated = [];
	api.debugger.sendCommand = async (_target, method, params) => {
		if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
		if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
		if (method === "Runtime.evaluate") {
			evaluated.push(params);
			return { result: { value: true } };
		}
		return {};
	};
	const state = { tabsByName: new Map([["docs", { tabId: 1, targetId: "target", documentGeneration: 1, url: "https://example.test/" }]]) };
	const result = await mod.handleOperation(state, "wait_for", { tabName: "docs", waitState: "text", text: "Hello", timeoutMs: 500 }, 0);
	assert.equal(result.kind, "rotom-browser-wait-for");
	assert.equal(result.matched, true);
	assert.equal(result.timedOut, false);
	assert.equal(evaluated.length, 1);
	assert.match(evaluated[0].expression, /waitPredicate/u);
});
