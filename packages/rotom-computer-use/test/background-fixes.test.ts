import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { prepareAction, prepareActionBatch, type ActionEnvironment } from "../src/actions.ts";
import { buildActRequest } from "../src/tools/act-request.ts";
import { parseLookResponse } from "../src/outline.ts";
import type { UiAction } from "../src/contract.ts";

// Experiment 1 (`/tmp/exp-cua-driver/report/REPORT-experiment1.md`) measured three
// background-mode defects against a real desktop: every observation waited out an 8 s
// ScreenCaptureKit timeout, headless typeText never reached the document, and a
// background double click never navigated. These are the offline halves of the fixes;
// the native self-test proves the pure Swift policy and the real desktop replay is
// reported separately.

const bridge = readFileSync(new URL("../native/macos/bridge.swift", import.meta.url), "utf8");
const policy = readFileSync(new URL("../native/macos/background_policy.swift", import.meta.url), "utf8");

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

test("background capture pays one short probe and then stops calling ScreenCaptureKit", () => {
	// The 8 s wait: a capture budget per call, and a session circuit that latches.
	assert.match(bridge, /let probeTimeout = ScreenCaptureProbe\.shared\.timeoutForNextCall\(\)/);
	assert.match(bridge, /if semaphore\.wait\(timeout: \.now\(\) \+ probeTimeout\) == \.timedOut \{/);
	assert.match(bridge, /ScreenCaptureProbe\.shared\.recordTimeout\(\)/);
	assert.match(bridge, /ScreenCaptureProbe\.shared\.recordAnswer\(listed: capturedImage\.value != nil\)/);
	// The path diagnostic must not sit in the numeric timings map, where a string
	// becomes 0 and reads like a zero millisecond capture.
	assert.match(bridge, /"capture": \["source": capture\?\.source \?\? "none", "screenCaptureKit": ScreenCaptureProbe\.shared\.status\]/);
	const capture = bridge.slice(bridge.indexOf("private func captureWindow(windowId: UInt32)"), bridge.indexOf("private func jpegData("));
	assert.ok(capture.length > 0);
	assert.doesNotMatch(capture, /seconds\(8\)/, "no capture path may keep the 8 s budget");
	// The bounds request used to add its own 2 s wait on the same hung API.
	assert.match(bridge, /ScreenCaptureProbe\.shared\.timeoutForNextCall\(\) != nil,\n\t\t\tlet scBounds = currentWindowBoundsViaScreenCaptureKit/);
	assert.match(policy, /static let firstProbeTimeout = DispatchTimeInterval\.milliseconds\(1_500\)/);
	assert.match(policy, /guard disabledReason == nil else \{ return nil \}/);
});

test("background typing prefers the AX caret insert and reports what it can prove", () => {
	assert.match(bridge, /let backgroundInsertion = delivery != "hid" && !requireTransport && !secureField && !webContent/);
	assert.match(bridge, /let landed = BackgroundPolicy\.insertionLanded\(before: beforeValue \?\? "", after: inserted, selected: beforeSelected \?\? "", inserted: text\)/);
	// An accepted write with an unreadable readback stays unknown and is never replayed.
	assert.match(bridge, /"outcome": "unknown",\s*\n\s*"performed": performed,\s*\n\s*"error": \["code": "background_input_unknown", "message": BackgroundTextCopy\.axReadbackUnknown\]/);
	assert.match(policy, /static func insertionLanded\(before: String, after: String, selected: String, inserted: String\) -> Bool/);
});

test("background shortcuts press the app menu item instead of posting a dropped key event", () => {
	assert.match(bridge, /if delivery != "hid", !requireTransport, let shortcut = BackgroundPolicy\.menuShortcut\(keys: keys\),\s*\n\s*let menuItem = findMenuKeyEquivalent\(pid: pid, shortcut: shortcut\)/);
	assert.match(bridge, /let status = AXUIElementPerformAction\(item\.element, kAXPressAction as CFString\)/);
	assert.match(bridge, /"verification": "caller_required"/, "a menu press is dispatch evidence, never a claim the file was saved");
	// A menu command belongs to the app, not the window: refuse when it would act on a
	// sibling document instead of the window this request targeted.
	assert.match(bridge, /guard menuCommandActsOnTargetWindow\(pid: pid, windowId: record\.windowId\) else \{/);
	assert.match(bridge, /BackgroundPolicy\.menuPressAllowed\(windowCount: windows\.count, targetIsMain: targetIsMain\)/);
	assert.match(policy, /static func menuPressAllowed\(windowCount: Int, targetIsMain: Bool\) -> Bool/);
	// The key-event path is still the fallback when no item declares the equivalent.
	assert.match(bridge, /\} else \{\s*\n\s*try postKeyPress\(keys: keys, pid: pid, delivery: delivery\)/);
	assert.match(policy, /static func menuShortcut\(keys: \[String\]\) -> MenuShortcut\?/);
});