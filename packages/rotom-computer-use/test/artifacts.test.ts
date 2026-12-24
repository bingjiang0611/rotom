import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	artifactCacheStats,
	clearArtifactCache,
	externalizeImage,
	externalizeOutline,
	resolveImageArtifact,
	resolveOutlineArtifact,
	setArtifactSession,
} from "../src/artifacts.ts";
import type { SerializedOutline, SerializedOutlineNode } from "../src/outline/types.ts";

function node(overrides: Partial<SerializedOutlineNode> = {}): SerializedOutlineNode {
	return {
		ref: "@r1",
		role: "AXButton",
		subrole: "",
		identifier: "",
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

function outline(overrides: Partial<SerializedOutline> = {}): SerializedOutline {
	return { lookId: "look-1", root: node({ children: [node({ ref: "@r2", title: "Cancel" })] }), ...overrides };
}

test("outline externalization returns a compact self-describing pointer and resolves in-process", () => {
	clearArtifactCache();
	const value = outline();
	const ref = externalizeOutline(value);
	assert.equal(ref.kind, "outline");
	assert.equal(ref.lookId, "look-1");
	assert.equal(ref.nodeCount, 2);
	assert.match(ref.ref, /^cu-outline:[0-9a-f]{16}$/);
	assert.match(ref.digest, /^[0-9a-f]{64}$/);
	assert.ok(ref.byteLength > ref.ref.length);
	assert.equal(ref.secure, false);
	assert.equal(resolveOutlineArtifact(ref.ref), value);
	assert.equal(JSON.stringify(ref).includes("\"children\""), false);
});

test("secure text fields are marked on the pointer so trace redaction survives resume", () => {
	clearArtifactCache();
	const ref = externalizeOutline(outline({ root: node({ secure: true }) }));
	assert.equal(ref.secure, true);
});

test("image externalization stores bytes out of details and keeps digest/mime", () => {
	clearArtifactCache();
	const base64 = Buffer.from("fake-jpeg-bytes").toString("base64");
	const ref = externalizeImage(base64, { mimeType: "image/jpeg", width: 10, height: 20 });
	assert.equal(ref.kind, "image");
	assert.equal(ref.mimeType, "image/jpeg");
	assert.equal(ref.width, 10);
	assert.equal(ref.height, 20);
	assert.match(ref.ref, /^cu-image:[0-9a-f]{16}$/);
	assert.equal(resolveImageArtifact(ref.ref), base64);
	assert.equal(JSON.stringify(ref).includes(base64), false);
});

test("cache is bounded and clears on session end", () => {
	clearArtifactCache();
	for (let index = 0; index < 70; index += 1) {
		externalizeOutline(outline({ lookId: `look-${index}`, root: node({ title: `Node ${index}` }) }));
	}
	const stats = artifactCacheStats();
	assert.ok(stats.outlines <= 64, `outline cache size ${stats.outlines}`);
	clearArtifactCache();
	assert.deepEqual(artifactCacheStats(), { outlines: 0, outlineBytes: 0, images: 0, imageBytes: 0 });
});

test("outline artifacts persist to a private bounded disk store across reload and session scope", (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "cu-artifacts-"));
	const previous = process.env.ROTOM_CU_ARTIFACT_DIR;
	process.env.ROTOM_CU_ARTIFACT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.ROTOM_CU_ARTIFACT_DIR;
		else process.env.ROTOM_CU_ARTIFACT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	setArtifactSession("session-a");
	clearArtifactCache();
	const value = outline({ lookId: "look-disk" });
	const ref = externalizeOutline(value);
	clearArtifactCache();
	assert.deepEqual(resolveOutlineArtifact(ref.ref), value, "memory clear must not wipe disk-backed artifacts");

	const sessionDirs = readdirSync(root);
	assert.equal(sessionDirs.length, 1);
	const sessionDir = path.join(root, sessionDirs[0]);
	assert.equal(statSync(sessionDir).mode & 0o777, 0o700);
	const file = readdirSync(sessionDir).find((name) => name.endsWith(".json"))!;
	const filePath = path.join(sessionDir, file);
	assert.equal(statSync(filePath).mode & 0o777, 0o600);

	setArtifactSession("session-b");
	assert.equal(resolveOutlineArtifact(ref.ref), undefined, "another session scope cannot resolve it");
	setArtifactSession("session-a");
	clearArtifactCache();
	assert.equal(resolveOutlineArtifact(ref.ref)?.lookId, "look-disk");

	for (let index = 0; index < 70; index += 1) {
		externalizeOutline(outline({ lookId: `disk-${index}`, root: node({ title: `Node ${index}` }) }));
	}
	const files = readdirSync(sessionDir).filter((name) => name.endsWith(".json"));
	assert.ok(files.length <= 64, `disk outline cache size ${files.length}`);

	// A symlinked artifact file must be refused rather than read through.
	const outside = path.join(root, "outside.json");
	writeFileSync(outside, JSON.stringify(outline({ lookId: "outside" })));
	externalizeOutline(value);
	const liveFile = path.join(sessionDir, `${ref.digest}.json`);
	unlinkSync(liveFile);
	symlinkSync(outside, liveFile);
	setArtifactSession("session-a");
	clearArtifactCache();
	assert.equal(resolveOutlineArtifact(ref.ref), undefined);
});
