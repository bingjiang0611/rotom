// Keypress evidence: wire readbacks for older clients, closed-failure rules and
// owner loss mid-dispatch.
import assert from "node:assert/strict";
import test from "node:test";
import { createOperationGuard } from "./chrome-extension/operation-guard.js";
import { keyboardFixture, deferred } from "./owner-fixture.mjs";

test("Chrome wire keeps full readbacks for older clients; compaction belongs to model presentation", async (t) => {
	const { mod, api, item, press } = await keyboardFixture(t);
	const send = api.debugger.sendCommand;
	let body = "Unchanged page body. ".repeat(1000);
	api.debugger.sendCommand = async (target, method, params) => {
		if (method === "Runtime.evaluate") return { result: { value: params.expression.includes("function collectRenderedText") ? body : ["Validation failed"] } };
		return send(target, method, params);
	};
	const first = await press();
	const second = await press();
	assert.equal(first.readback.nodes.some((node) => node.role === "document-text"), true);
	assert.equal(second.readback.nodes.some((node) => node.role === "document-text"), true);
	assert.equal(second.readback.nodes.some((node) => node.role === "page-alert"), true);
	assert.deepEqual(second.effect.expectation, { requested: "value=empty", outcome: "met" });
	assert.equal(second.acknowledged, true);
	assert.equal(second.readback.textBaselineEpoch, undefined);
	assert.equal(second.readback.omittedUnchangedTextNodes, undefined);
	assert.equal(second.readback.contentComplete, false);
	assert.equal(second.readback.contentCoverage, "rendered-dom");
	body = "Changed page body";
	const changed = await press();
	assert.equal(changed.readback.nodes.find((node) => node.role === "document-text").name, body);
	body = "Unchanged page body. ".repeat(1000);
	const reverted = await press();
	assert.equal(reverted.readback.nodes.some((node) => node.role === "document-text"), true, "a reversion must not disappear against an older snapshot");
	const snapshot = await mod.observation("docs", item, () => {});
	assert.equal(snapshot.nodes.some((node) => node.role === "document-text"), true, "explicit snapshot still includes text");
	assert.equal(item.textBaseline, undefined, "Chrome has no presentation cache");
});

for (const scope of ["r", "f1"]) test(`Chrome keypress commits one callback tag with scoped focus/readback: ${scope}`, async (t) => {
	const { press, chips, commands } = await keyboardFixture(t, { scope });
	const result = await press();
	assert.deepEqual(chips, ["http://127.0.0.1:17472/oauth/callback"]);
	assert.equal(result.acknowledged, true);
	assert.equal(result.effect.focusVerified, true);
	assert.equal(result.effect.backgroundPreserved, true);
	assert.equal(result.effect.target.changed, true);
	assert.deepEqual(result.effect.expectation, { requested: "value=empty", outcome: "met" });
	const events = commands.filter((call) => call.method === "Input.dispatchKeyEvent");
	assert.deepEqual(events.map((call) => call.params), [
		{ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0, type: "keyDown", text: "\r", unmodifiedText: "\r" },
		{ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0, type: "keyUp" },
	]);
	assert.ok(events.every((call) => JSON.stringify(call.debuggee) === JSON.stringify(scope === "r" ? { tabId: 1 } : { tabId: 1, sessionId: "child" })));
	assert.deepEqual(commands.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").map((call) => call.params.enabled), [true, false]);
	assert.deepEqual(commands.filter((call) => call.method === "tabs.update").map((call) => call.id), [3], "dispatch 前记下用户焦点，dispatch 后恢复");
	assert.equal(commands.some((call) => ["Input.insertText", "Page.bringToFront"].includes(call.method)), false);
});

for (const key of ["Tab", "Escape"]) test(`Chrome keypress ${key} has no text insertion`, async (t) => {
	const { press, chips, commands } = await keyboardFixture(t);
	await press({ key });
	assert.deepEqual(chips, []);
	const events = commands.filter((call) => call.method === "Input.dispatchKeyEvent");
	assert.deepEqual(events.map((call) => call.params.type), ["rawKeyDown", "keyUp"]);
	assert.ok(events.every((call) => call.params.key === key && call.params.text === undefined));
});

test("Chrome keypress fails closed for invalid keys, stale/read-only refs and stolen focus", async (t) => {
	const { press, commands, item } = await keyboardFixture(t, { focus: false });
	for (const payload of [{ key: "Meta+Enter" }, { key: undefined }, { targetRef: undefined }, { targetRef: "ax_0_1" }, { targetRef: "ax_1_2" }, { text: "\n" }, { x: 10 }, {}]) await assert.rejects(press(payload), /interaction|targetRef/u);
	item.lastObservationNodes[0].role = "document-text";
	await assert.rejects(press(), /read-only/u);
	assert.equal(commands.some((call) => call.method === "Input.dispatchKeyEvent"), false);
});

for (const change of ["removed", "navigation", "frame"]) test(`Chrome keypress rejects target changed by focus handler: ${change}`, async (t) => {
	const { press, commands } = await keyboardFixture(t, { scope: "f1", onFocus({ input, item, mod }) {
		if (change === "removed") input.isConnected = false;
		if (change === "navigation") item.documentGeneration++;
		if (change === "frame") mod.childSessionsByTabId.clear();
	} });
	await assert.rejects(press(), /focus|stale/u);
	assert.equal(commands.some((call) => call.method === "Input.dispatchKeyEvent"), false);
});

test("Chrome keypress never replays keyDown or dispatches keyUp after owner loss", { timeout: 5000 }, async (t) => {
	const entered = deferred(), release = deferred();
	const { press, commands, chips } = await keyboardFixture(t, { onKey: async () => { entered.resolve(); await release.promise; } });
	const state = { epoch: 0, operationRevisions: new Map(), generation: "old" }; const guard = createOperationGuard(state, 0);
	const pending = press({}, guard.assert); const rejected = assert.rejects(pending, /invalidated/u);
	await entered.promise; guard.invalidate(); release.resolve(); await rejected;
	assert.equal(chips.length, 1, "the unknown keyDown may already have committed the tag");
	assert.deepEqual(commands.filter((call) => call.method === "Input.dispatchKeyEvent").map((call) => call.params.type), ["keyDown"]);
});
