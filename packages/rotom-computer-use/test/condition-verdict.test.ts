/**
 * Truncation completeness: a miss is not an absence.
 *
 * These are the decision rules behind `wait_for` and `act_ui.expect` on a browser page,
 * where an accessibility read can fail or be cut short. The truth table is the whole
 * contract, so it is asserted directly instead of through a live CDP page.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseLookResponse, serializeOutline } from "../src/outline.ts";
import { confirmedGoneV1, observationVerdictV1, outlineTruncatedV1 } from "../src/tools/condition-verdict.ts";

test("an incomplete scan can prove presence but never absence", () => {
	// Presence is evidence even from a partial read: the node was actually there.
	assert.equal(observationVerdictV1({ present: true, wantsAbsence: false, scanComplete: false }), "satisfied");
	assert.equal(observationVerdictV1({ present: true, wantsAbsence: true, scanComplete: false }), "unsatisfied");
	// A miss from a partial read answers nothing.
	assert.equal(observationVerdictV1({ present: false, wantsAbsence: true, scanComplete: false }), "unknown");
	assert.equal(observationVerdictV1({ present: false, wantsAbsence: false, scanComplete: false }), "unknown");
});

test("a complete scan answers both directions", () => {
	assert.equal(observationVerdictV1({ present: false, wantsAbsence: true, scanComplete: true }), "satisfied");
	assert.equal(observationVerdictV1({ present: false, wantsAbsence: false, scanComplete: true }), "unsatisfied");
	assert.equal(observationVerdictV1({ present: true, wantsAbsence: true, scanComplete: true }), "unsatisfied");
	assert.equal(observationVerdictV1({ present: true, wantsAbsence: false, scanComplete: true }), "satisfied");
});

test("a gone answer contradicted by a confirming observation is not an absence", () => {
	assert.equal(confirmedGoneV1({ goneReported: true, stillPresent: false }), true);
	assert.equal(confirmedGoneV1({ goneReported: true, stillPresent: true }), false);
	assert.equal(confirmedGoneV1({ goneReported: false, stillPresent: true }), false);
	assert.equal(confirmedGoneV1({ goneReported: false, stillPresent: false }), false);
});
test("a truncated walk is direct evidence, so an absence over it stays unknown", () => {
	assert.equal(outlineTruncatedV1({ children: [] }), false);
	assert.equal(outlineTruncatedV1({ children: [{ children: [] }, { children: [{ truncated: true }] }] }), true);
	// A cycle must not hang the check, and a non-object is simply not truncated.
	const cyclic: { children: unknown[]; truncated?: boolean } = { children: [] };
	cyclic.children.push(cyclic);
	assert.equal(outlineTruncatedV1(cyclic), false);
	assert.equal(outlineTruncatedV1(undefined), false);
});

test("parsed Outline and SerializedOutline wrappers carry truncated markers to bridge callers", () => {
	const truncatedLook = parseLookResponse({
		lookId: "look-trunc",
		window: { windowId: 1, role: "AXWindow" },
		outline: {
			ref: "w0",
			role: "AXWindow",
			children: [
				{ ref: "w1", role: "AXGroup", children: [] },
				{ ref: "w2", role: "AXScrollArea", truncated: true, children: [] },
			],
		},
	});
	const cleanLook = parseLookResponse({
		lookId: "look-clean",
		window: { windowId: 1, role: "AXWindow" },
		outline: {
			ref: "w0",
			role: "AXWindow",
			children: [{ ref: "w1", role: "AXButton", children: [] }],
		},
	});
	assert.equal(outlineTruncatedV1(truncatedLook.parsedOutline!), true);
	assert.equal(outlineTruncatedV1(serializeOutline(truncatedLook.parsedOutline!)), true);
	assert.equal(outlineTruncatedV1(cleanLook.parsedOutline!), false);
	assert.equal(outlineTruncatedV1(serializeOutline(cleanLook.parsedOutline!)), false);
});
