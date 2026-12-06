import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { prepareAction, prepareActionBatch, type ActionEnvironment } from "../src/actions.ts";
import { buildActRequest } from "../src/tools/act-request.ts";
import { parseLookResponse } from "../src/outline.ts";
import type { UiAction } from "../src/contract.ts";

// Experiment 1 measured three background-mode defects against a real desktop.
// The TS-side routing fixes (left double-click -> guarded AXOpen and focus-preserving
// batch preflight) ship in .rotom.17 while reusing the host-safe .rotom.15 native
// helper binaries; the Swift native changes remain on branch `feat/cu-bg-fixes`
// pending clean VM replay.

function environment(actions: string[], pictureOnly = false): ActionEnvironment {
	const outline = parseLookResponse({
		lookId: "bg-fix-test",
		outline: { ref: "e1", role: "AXCell", actions, pictureOnly, rect: { x: 1, y: 2, w: 3, h: 4 } },
	}).parsedOutline;
	assert.ok(outline?.root);
	const node = outline.root;
	return { headless: true, node: () => node, center: () => ({ x: 2, y: 3 }), validatePoint: () => undefined };
}

function prepare(action: UiAction, env: ActionEnvironment = environment(["AXOpen"])) {
	return prepareAction(action, { currentFocus: false }, env);
}

/** A text field the outline marks as editable, plus a look image for focus targets. */
function textFieldEnvironment(): ActionEnvironment {
	const outline = parseLookResponse({
		lookId: "bg-fix-field",
		outline: { ref: "e1", role: "AXTextField", value: "", actions: ["AXPress"], rect: { x: 1, y: 2, w: 3, h: 4 } },
	}).parsedOutline;
	assert.ok(outline?.root);
	const node = outline.root;
	return {
		headless: false,
		image: { width: 100, height: 100 },
		node: () => node,
		center: () => ({ x: 2, y: 3 }),
		validatePoint: () => undefined,
	};
}

test("a background double click on an AXOpen node runs the open command, not two dropped clicks", () => {
	const action = prepare({ action: "click", ref: "@e1", clickCount: 2 });
	assert.equal(action.action, "open");
	assert.deepEqual(action.target, { ref: "e1" });
	// The open path stays the guarded one: no preflight, approval or click params are invented here.
	assert.deepEqual(action.params, {});
	assert.equal(action.needsForeground, false);
	const request = buildActRequest({
		action, lookId: "bg-fix-test", pid: 4242, policy: "background", delivery: "pid", cursorAgentId: "session:bg-fix-test",
	});
	assert.equal(request.action, "open");
	assert.deepEqual(request.target, { ref: "e1" });
	assert.equal((request.params as Record<string, unknown>).clickCount, undefined);
});

test("press follows the same rule, and everything else stays a click", () => {
	assert.equal(prepare({ action: "press", ref: "@e1", clickCount: 2 }).action, "open");
	assert.equal(prepare({ action: "click", ref: "@e1" }).action, "click", "a single click is never an open");
	assert.equal(prepare({ action: "click", ref: "@e1", clickCount: 1 }).action, "click");
	assert.equal(
		prepare({ action: "click", ref: "@e1", clickCount: 2 }, environment(["AXPress"])).action,
		"click",
		"no AXOpen capability means the physical double click is kept",
	);
	assert.equal(
		prepare({ action: "click", ref: "@e1", clickCount: 2 }, environment(["AXOpen"], true)).action,
		"click",
		"a picture-only node has no wire ref to open",
	);
	assert.equal(prepare({ action: "click", x: 5, y: 6, clickCount: 2 }).action, "click", "a coordinate double click has no ref to open");
});

test("a right or middle double click keeps its physical click", () => {
	for (const button of ["right", "middle"] as const) {
		const action = prepare({ action: "click", ref: "@e1", clickCount: 2, button });
		assert.equal(action.action, "click", `${button} double click is not an AXOpen`);
		assert.ok("params" in action && action.params.clickCount === 2);
	}
});

test("a batch that types into the field it just clicked survives preflight", () => {
	// The preflight must carry focus forward exactly as the native batch does. With one
	// frozen `{ currentFocus: false }` the second step looked like a ref-less write with
	// nowhere to go and the whole batch was refused before dispatch.
	const env = textFieldEnvironment();
	const batch: UiAction[] = [
		{ action: "click", ref: "@e1" },
		{ action: "typeText", text: "fixture" },
		{ action: "keypress", keys: ["Enter"] },
	];
	const prepared = prepareActionBatch(batch, env);
	assert.equal(prepared.length, 3);
	assert.equal(prepared[0].establishesFocus, true);
	const typed = prepared[1];
	assert.ok(typed.action === "typeText" || typed.action === "keypress");
	assert.deepEqual(typed.target, { focus: { x: 50, y: 50 } });
	assert.equal(typed.usesCurrentFocus, true);
	assert.equal(prepared[2].usesCurrentFocus, true);
	// Control: the frozen state this replaced rejects the same second step.
	assert.throws(() => prepareAction(batch[1], { currentFocus: false }, env), /requires either ref or both x and y/u);
});

test("the transaction preflights the prepared action so a routed double click still gets its open target", () => {
	// Without this, a routed double click reaches the helper with no openTarget and is
	// refused as `open_target_changed` — a silent regression to "didnt".
	const source = readFileSync(new URL("../src/bridge.ts", import.meta.url), "utf8");
	const loop = source.slice(source.indexOf("const openTargets: Array<OpenTarget | undefined> = [];"), source.indexOf("const lease = transactionLeaseContext("));
	assert.ok(loop.includes("prepareActionBatch(actions, actionEnvironment(look, headless))"), "preflight prepares the batch in dispatch order");
	assert.ok(loop.includes("preparedNames = preparedSteps.map((prepared) => prepared.action)"));
	assert.doesNotMatch(loop, /prepareUiAction\(action, \{ currentFocus: false \}/, "one frozen focus state must not prepare a batch");
	assert.ok(source.includes("transactionLeaseContext(actions, look.parsedOutline, openTargets, preparedNames)"));
	assert.ok(source.includes("...(name === \"open\" ? { openTarget: openTargets[index]?.kind ?? \"unknown\" } : {})"), "the broker sees the routed open, not the click");
});