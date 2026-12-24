import assert from "node:assert/strict";
import test from "node:test";
import { pruneStructuralWrappersV1 } from "./chrome-extension/observation-ranking.js";
import { collectRenderedText } from "./chrome-extension/rendered-text.js";
import { openShadowRootsOfV1 } from "./chrome-extension/full-read.js";
import { modalOccluderV1 } from "./chrome-extension/hit-test.js";
import { interactiveObservationNodesV1, diffInteractiveNodesV1, rememberObservationRefsV1 } from "./chrome-extension/interaction-observation.js";
import { browserResult, untrustedPageFenceV1 } from "./tool-results.ts";
import { pruneIrrelevantInspectFieldsV1 } from "./inspect-execute.ts";

test("structural wrappers prune empty generic/none/presentation but keep named or stateful ones", () => {
	const nodes = [
		{ role: "generic", name: "", states: [] },
		{ role: "none", name: "", states: [] },
		{ role: "presentation", name: "", states: [] },
		{ role: "generic", name: "card region", states: [] },
		{ role: "generic", name: "", states: ["expanded"] },
		{ role: "button", name: "Save", states: [] },
		{ role: "heading", name: "Title", states: [] },
		{ role: "alert", name: "Saved", states: [] },
		{ role: "StaticText", name: "hello", states: [] },
	];
	const kept = pruneStructuralWrappersV1(nodes);
	assert.deepEqual(kept.map((node) => `${node.role}:${node.name}`), [
		"generic:card region",
		"generic:",
		"button:Save",
		"heading:Title",
		"alert:Saved",
		"StaticText:hello",
	]);
});

test("per-call nonce fence wraps JSON and never repeats the nonce", () => {
	const first = untrustedPageFenceV1("abc123");
	assert.equal(first.open, '<untrusted-page-content nonce="abc123">');
	assert.equal(first.close, '</untrusted-page-content nonce="abc123">');
	const a = browserResult({ schemaVersion: 1, kind: "rotom-test", value: "ok" });
	const b = browserResult({ schemaVersion: 1, kind: "rotom-test", value: "ok" });
	const textA = a.content[0].text;
	const textB = b.content[0].text;
	const matchA = textA.match(/^<untrusted-page-content nonce="([0-9a-f]+)">\n([\s\S]+)\n<\/untrusted-page-content nonce="\1">$/u);
	const matchB = textB.match(/^<untrusted-page-content nonce="([0-9a-f]+)">\n([\s\S]+)\n<\/untrusted-page-content nonce="\1">$/u);
	assert.ok(matchA && matchB);
	assert.notEqual(matchA[1], matchB[1], "nonce must be fresh per call");
	assert.deepEqual(JSON.parse(matchA[2]), { schemaVersion: 1, kind: "rotom-test", value: "ok" });
});

test("rendered text pierces open shadow DOM without duplicating light DOM text", () => {
	const textNode = { nodeType: 3, nodeValue: "Shadow Secret" };
	const shadowRoot = { nodeType: 11, childNodes: [textNode], querySelectorAll: () => [] };
	const host = { nodeType: 1, tagName: "DIV", shadowRoot, childNodes: [], querySelectorAll: () => [] };
	const body = { nodeType: 1, innerText: "Light Text", childNodes: [host], querySelectorAll: () => [host] };
	const fakeWindow = { document: { body }, frames: [] };
	const text = collectRenderedText(fakeWindow);
	assert.match(text, /Light Text/u);
	assert.match(text, /Shadow Secret/u);
});

test("open shadow roots are discovered across nested hosts and bounded", () => {
	const innerShadow = { querySelectorAll: () => [] };
	const innerHost = { shadowRoot: innerShadow };
	const outerShadow = { querySelectorAll: () => [innerHost] };
	const outerHost = { shadowRoot: outerShadow };
	const doc = { querySelectorAll: () => [outerHost] };
	const roots = openShadowRootsOfV1(doc, 8);
	assert.deepEqual(roots, [outerShadow, innerShadow]);
	assert.deepEqual(openShadowRootsOfV1(doc, 1), [outerShadow]);
});

test("modal occluders fail closed while plain overlays may probe interior points", () => {
	assert.equal(modalOccluderV1({ role: "dialog" }), true);
	assert.equal(modalOccluderV1({ role: "alertdialog" }), true);
	assert.equal(modalOccluderV1({ nodeName: "dialog" }), true);
	assert.equal(modalOccluderV1({ ariaModal: true, role: "generic" }), true);
	assert.equal(modalOccluderV1({ role: "generic", nodeName: "div" }), false);
	assert.equal(modalOccluderV1({ modal: true, role: "generic" }), true);
	assert.equal(modalOccluderV1(undefined), false);
});

test("inspect field pruning ignores harmless defaults and reports exact removal list", () => {
	assert.deepEqual(pruneIrrelevantInspectFieldsV1({ operation: "extract", extract: "table", selector: "#t", failedOnly: false }, "extract"), { operation: "extract", extract: "table", selector: "#t" });
	assert.throws(() => pruneIrrelevantInspectFieldsV1({ operation: "extract", extract: "table", requestId: "req-1" }, "extract"), /requestId/u);
	assert.throws(() => pruneIrrelevantInspectFieldsV1({ operation: "extract", extract: "table", resourceType: "" }, "extract"), /resourceType/u, "empty strings outside their operation are rejected, not silently dropped");
	assert.throws(() => pruneIrrelevantInspectFieldsV1({ operation: "open", tabId: null }, "open"), /tabId/u);
	assert.throws(() => pruneIrrelevantInspectFieldsV1({ operation: "extract", extract: "table", limit: 5 }, "extract"), /limit/u);
	assert.throws(() => pruneIrrelevantInspectFieldsV1({ operation: "snapshot", failedOnly: true, resourceType: "XHR" }, "snapshot"), /failedOnly, resourceType/u);
	assert.deepEqual(pruneIrrelevantInspectFieldsV1({ operation: "wait_for", waitState: "visible", selector: "#ready", text: "Saved", timeoutMs: 1000 }, "wait_for"), { operation: "wait_for", waitState: "visible", selector: "#ready", text: "Saved", timeoutMs: 1000 });
});

test("interactive observation diff reports added/removed/changed and remembers ref roles", () => {
	const baseline = [
		{ ref: "r1", backendNodeId: 1, role: "button", name: "Save", states: [] },
		{ ref: "r2", backendNodeId: 2, role: "button", name: "Cancel", states: [] },
	];
	const after = [
		{ ref: "r1", backendNodeId: 1, role: "button", name: "Save", states: ["disabled"] },
		{ ref: "r3", backendNodeId: 3, role: "alert", name: "Saved", states: [] },
	];
	const diff = diffInteractiveNodesV1(baseline, after);
	assert.equal(diff.changed.length, 1);
	assert.equal(diff.added[0].name, "Saved");
	assert.equal(diff.removed[0].name, "Cancel");
	const item = { observationRefIndex: new Map() };
	rememberObservationRefsV1(item, [{ ref: "g1:1", backendNodeId: 1, role: "button", name: "Save", states: [] }]);
	assert.equal(item.observationRefIndex.get("g1:1").role, "button");
	assert.equal(interactiveObservationNodesV1([{ ref: "g1:1", backendNodeId: 1, role: "button", name: "Save", states: [] }]).length, 1);
});
