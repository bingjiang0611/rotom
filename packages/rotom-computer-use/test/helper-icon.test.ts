import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HELPER_DISPLAY_NAME, HELPER_ICON_NAME } from "../src/platform/macos/helper-path.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("the icon is a well-formed icns with PNG chunks from 16 to 1024 px", () => {
	const data = readFileSync(path.join(root, "assets", "macos", `${HELPER_ICON_NAME}.icns`));
	assert.equal(data.subarray(0, 4).toString("ascii"), "icns");
	assert.equal(data.readUInt32BE(4), data.length);
	const kinds: string[] = [];
	for (let offset = 8; offset < data.length;) {
		const length = data.readUInt32BE(offset + 4);
		assert.ok(length > 8 && offset + length <= data.length, "chunk length stays inside the file");
		assert.ok(data.subarray(offset + 8, offset + 16).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "chunk holds a PNG");
		kinds.push(data.subarray(offset, offset + 4).toString("ascii"));
		offset += length;
	}
	assert.deepEqual(kinds, ["icp4", "icp5", "icp6", "ic07", "ic08", "ic09", "ic10"]);
});

test("both bundle builders carry the display name and icon, and keep the grant identity", () => {
	for (const file of ["scripts/build-native.mjs", "scripts/setup-helper.mjs"]) {
		const source = read(file);
		assert.match(source, /<key>CFBundleDisplayName<\/key><string>\$\{HELPER_DISPLAY_NAME\}<\/string>/, file);
		assert.match(source, /<key>CFBundleIconFile<\/key><string>\$\{HELPER_ICON_NAME\}<\/string>/, file);
		// The bundle name and id are what grants and helper attribution key on.
		assert.match(source, /<key>CFBundleName<\/key><string>pi-computer-use<\/string>/, file);
		assert.match(source, /assets", "macos", `\$\{HELPER_ICON_NAME\}\.icns`/, file);
	}
	assert.equal(HELPER_DISPLAY_NAME, "Rotom Computer Use");
	const manifest = JSON.parse(read("package.json"));
	assert.ok(manifest.files.includes(`assets/macos/${HELPER_ICON_NAME}.icns`), "the source-fallback install needs the icon in the package");
});

test("the release bundle copies the icon before it is signed", () => {
	const source = read("scripts/build-native.mjs");
	const copy = source.indexOf(`${"$"}{HELPER_ICON_NAME}.icns`), sign = source.indexOf("await signBinary(bundle);");
	assert.ok(copy > 0 && sign > copy);
});
