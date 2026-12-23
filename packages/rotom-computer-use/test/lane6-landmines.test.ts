import assert from "node:assert/strict";
import test from "node:test";
import { computerUseEvidenceResult } from "../src/recovery.ts";
import { helperLeaseResourceKey, leasePidOf, signLeaseToken, verifyLeaseToken } from "../src/broker/lease-token.ts";
import { outlineFingerprint } from "../src/view.ts";
import { desktopResourceKey } from "../src/bridge.ts";
import { shouldUseCdpFastLane } from "../src/cdp-tab-pick.ts";
import type { SerializedOutline, SerializedOutlineNode } from "../src/outline/types.ts";

function actResult(execution: Record<string, unknown>) {
	return {
		content: [{ type: "text", text: "Executed 1 action" }, { type: "image", data: "x", mimeType: "image/jpeg" }],
		details: { status: "ok", capture: { stateId: "successor" }, execution },
	};
}

test("computed diff is promoted to structured evidence when no explicit expect is given", () => {
	const changed = computerUseEvidenceResult("act_ui", actResult({
		outcome: "worked",
		verification: { status: "observed_change", source: "observed_diff", changedNodeCount: 4, screenshotChanged: true },
	}));
	const changedText = changed.content[0].text!;
	assert.match(changedText, /outcome=worked; verification=observed_change/u);
	assert.match(changedText, /observable UI change followed dispatch \(4 changed node\(s\)\)/u);
	assert.match(changedText, /tool-level evidence, not proof of the business effect/u);
	assert.doesNotMatch(changedText, /Business effect remains unproven/u);

	const unchanged = computerUseEvidenceResult("act_ui", actResult({
		outcome: "worked",
		verification: { status: "no_observed_change", source: "observed_diff", changedNodeCount: 0, screenshotChanged: false },
	}));
	const unchangedText = unchanged.content[0].text!;
	assert.match(unchangedText, /verification=no_observed_change/u);
	assert.match(unchangedText, /Do not replay a write just because no change was observed/u);
	assert.match(unchangedText, /Business effect remains unproven/u);
});

test("unverified target_closed reports observed_change and keeps the unproven-business-effect warning", () => {
	const closed = computerUseEvidenceResult("act_ui", actResult({
		outcome: "didnt",
		verification: { status: "observed_change", source: "target_closed", gone: true },
	}));
	const text = closed.content[0].text!;
	assert.match(text, /verification=observed_change/u);
	assert.match(text, /target window closed after dispatch/u);
	assert.match(text, /Business effect remains unproven/u);
});

test("a clean target_closed result is a verified outcome, not a post-action failure", () => {
	const closed = computerUseEvidenceResult("act_ui", actResult({
		outcome: "worked",
		verification: { status: "verified", source: "target_closed", gone: true },
	}));
	const text = closed.content[0].text!;
	assert.match(text, /verification=verified/u);
	assert.match(text, /target window closed as a verified outcome/u);
	assert.doesNotMatch(text, /Business effect remains unproven/u);
});

test("desktop resource keys use the OS-stable pid scope, never ephemeral session @r refs", () => {
	assert.equal(desktopResourceKey({ pid: 812, windowRef: "@r1", windowId: 7 }), "desktop-pid:812");
	assert.equal(desktopResourceKey({ pid: 812, windowRef: "@r2", windowId: 9 }), "desktop-pid:812");
});

test("CDP observation fast lane skips visual mode and disabled browser use", () => {
	const base = { isMinimized: false, imageMode: "auto" as const, readText: "auto" as const, browserUseAllowed: true, isChromeFamily: true, isElectronOrChromium: false };
	assert.equal(shouldUseCdpFastLane(base), true);
	assert.equal(shouldUseCdpFastLane({ ...base, imageMode: "always" }), false);
	assert.equal(shouldUseCdpFastLane({ ...base, readText: "always" }), false);
	assert.equal(shouldUseCdpFastLane({ ...base, browserUseAllowed: false }), false);
	assert.equal(shouldUseCdpFastLane({ ...base, isMinimized: true }), false);
});

test("window-scoped desktop resource keys keep the helper's pid lease contract", () => {
	const windowKey = "desktop-window:812:win-7";
	assert.equal(leasePidOf(windowKey), 812);
	assert.equal(leasePidOf("desktop-pid:812"), 812);
	assert.equal(leasePidOf("desktop-window:oops:win-7"), undefined);
	assert.equal(helperLeaseResourceKey(windowKey), "desktop-pid:812");
	assert.equal(helperLeaseResourceKey("app:com.example.App"), "app:com.example.App");

	const secret = Buffer.alloc(32, 3);
	const now = 1_000_000;
	const lease = { agentId: "session:a", resourceKey: windowKey, leaseId: "lease-1", expiresAt: now + 60_000 };
	const token = signLeaseToken(secret, {
		agentId: lease.agentId,
		resourceKey: helperLeaseResourceKey(lease.resourceKey),
		pid: leasePidOf(lease.resourceKey),
		leaseId: lease.leaseId,
		expiresAt: lease.expiresAt,
	});
	const verified = verifyLeaseToken(secret, token, now);
	assert.equal(verified.ok, true);
	if (verified.ok) {
		assert.equal(verified.claims.resourceKey, "desktop-pid:812");
		assert.equal(verified.claims.pid, 812);
	}
});

function node(overrides: Partial<SerializedOutlineNode> = {}): SerializedOutlineNode {
	return {
		ref: "@e1",
		role: "AXButton",
		subrole: "",
		identifier: "save-button",
		title: "Save",
		description: "",
		value: "",
		actions: [],
		canPress: true,
		canFocus: false,
		canSetValue: false,
		canScroll: false,
		canIncrement: false,
		canDecrement: false,
		isTextInput: false,
		secure: false,
		focused: false,
		offscreen: false,
		pictureOnly: false,
		truncated: false,
		text: [],
		children: [],
		...overrides,
	};
}

test("outline fingerprint ignores refs/focus but detects value, text, rect, visibility and truncation changes", () => {
	const a: SerializedOutline = { lookId: "look-a", root: node({ ref: "@e1", focused: true, children: [node({ ref: "@e2", title: "Name" })] }) };
	const b: SerializedOutline = { lookId: "look-b", root: node({ ref: "@e9", focused: false, children: [node({ ref: "@e8", title: "Name" })] }) };
	const c: SerializedOutline = { lookId: "look-c", root: node({ ref: "@e1", children: [node({ ref: "@e2", title: "Delete" })] }) };
	const d: SerializedOutline = { lookId: "look-d", root: node({ ref: "@e1", children: [node({ ref: "@e2", title: "Name", value: "typed" })] }) };
	const e: SerializedOutline = { lookId: "look-e", root: node({ ref: "@e1", children: [node({ ref: "@e2", title: "Name", text: [{ string: "OCR", confidence: 1 }] })] }) };
	const f: SerializedOutline = { lookId: "look-f", root: node({ ref: "@e1", children: [node({ ref: "@e2", title: "Name", rect: { x: 1, y: 2, w: 3, h: 4 } })] }) };
	const g: SerializedOutline = { lookId: "look-g", root: node({ ref: "@e1", children: [node({ ref: "@e2", title: "Name", offscreen: true })] }) };
	const h: SerializedOutline = { lookId: "look-h", root: node({ ref: "@e1", children: [node({ ref: "@e2", title: "Name", truncated: true })] }) };
	assert.equal(outlineFingerprint(a), outlineFingerprint(b));
	for (const changed of [c, d, e, f, g, h]) {
		assert.notEqual(outlineFingerprint(a), outlineFingerprint(changed));
	}
});
