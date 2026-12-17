import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { VERIFIED_THIRD_PARTY_PACKAGES } from "./product-config.mjs";
import { verifyThirdPartyPackageContract } from "./verify-pi-runtime.mjs";

const source = resolve(import.meta.dirname, "../extensions/third-party");
const archiveName = VERIFIED_THIRD_PARTY_PACKAGES["pi-subagents"].archive;

test("maintained Goal source and selected vendor archive are byte-identical", async () => {
	const archive = join(source, VERIFIED_THIRD_PARTY_PACKAGES["@narumitw/pi-goal"].archive);
	const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 256_000 }).trim().split("\n");
	for (const file of files) {
		assert.match(file, /^package\/(?:src\/[a-z-]+\.ts|package\.json|README\.md|UPSTREAM\.md|LICENSE)$/u);
		const tracked = resolve(import.meta.dirname, "../../packages/rotom-goal", file.slice("package/".length));
		assert.deepEqual(execFileSync("tar", ["-xOf", archive, file], { maxBuffer: 256_000 }), await readFile(tracked), file);
	}
});

test("maintained Background source and selected vendor archive are byte-identical", async () => {
	const archive = join(source, VERIFIED_THIRD_PARTY_PACKAGES["pi-background"].archive);
	const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 256_000 }).trim().split("\n");
	assert.ok(files.includes("package/extensions/log-file.ts"), "private job logs must ship");
	for (const file of files) {
		assert.match(file, /^package\/(?:extensions\/[a-z-]+\.ts|package\.json|README\.md|UPSTREAM\.md|LICENSE)$/u);
		const tracked = resolve(import.meta.dirname, "../../packages/rotom-background", file.slice("package/".length));
		assert.deepEqual(execFileSync("tar", ["-xOf", archive, file], { maxBuffer: 256_000 }), await readFile(tracked), file);
	}
});

test("selected Subagent archive includes current closure projection, runner drain and supervisor schema fixes", async () => {
	const archive = join(source, VERIFIED_THIRD_PARTY_PACKAGES["pi-subagents"].archive);
	for (const file of ["src/extension/ephemeral-surface.ts", "src/extension/index.ts", "src/runs/background/wait-tool.ts", "src/runs/background/process-terminal.ts", "src/runs/background/runner-drain.ts", "src/runs/background/subagent-runner.ts", "src/runs/background/active-async-capacity.ts", "src/intercom/native-supervisor-channel.ts"]) {
		const tracked = resolve(import.meta.dirname, "../../packages/rotom-subagents", file);
		assert.deepEqual(execFileSync("tar", ["-xOf", archive, `package/${file}`], { maxBuffer: 512_000 }), await readFile(tracked), file);
	}
});

test("Computer Use archive carries the current native, routing, installer and package sources", async () => {
	const archive = join(source, VERIFIED_THIRD_PARTY_PACKAGES["@injaneity/pi-computer-use"].archive);
	for (const file of ["package.json", "UPSTREAM.md", "extensions/computer-use.ts", "src/recovery.ts", "src/permissions.ts", "src/broker/client.ts", "src/broker/paths.ts", "src/policy/gate.ts", "src/broker/approval-ui.ts", "src/broker/user-control.ts", "src/open-target.ts", "src/takeover.ts", "src/platform/macos/permissions.ts", "src/platform/macos/helper-path.mjs", "src/platform/macos/helper-path.d.mts", "native/macos/agent_cursor.swift", "native/macos/agent_cursor_motion.swift", "native/macos/background_policy.swift", "native/macos/background_text.swift", "native/macos/bridge.swift", "native/macos/permission_guide.swift", "native/macos/permission_guide_test.swift", "src/bridge.ts", "src/constants/copy.ts", "src/platform/types.ts", "src/platform/macos/helper.ts", "src/platform/linux/helper.ts", "scripts/build-native.mjs", "scripts/setup-helper.mjs", "scripts/macos-sources.mjs", "scripts/helper-update.mjs", "src/constants/helper-update.mjs", "src/broker/daemon-entry.mjs", "assets/macos/AppIcon.icns"]) {
		const tracked = resolve(import.meta.dirname, "../../packages/rotom-computer-use", file);
		assert.deepEqual(execFileSync("tar", ["-xOf", archive, `package/${file}`], { maxBuffer: 1_000_000 }), await readFile(tracked), file);
	}
});

test("Computer Use universal artifact is valid, dual-architecture and contains no personal signing identity", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "rotom-computer-archive-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const archive = join(source, VERIFIED_THIRD_PARTY_PACKAGES["@injaneity/pi-computer-use"].archive);
	execFileSync("tar", ["-xzf", archive, "-C", root, "package/prebuilt/macos/universal"]);
	const app = join(root, "package/prebuilt/macos/universal/pi-computer-use.app");
	const plist = await readFile(join(app, "Contents/Info.plist"), "utf8");
	assert.match(plist, /<key>CFBundleDisplayName<\/key><string>Rotom Computer Use<\/string>/u);
	assert.match(plist, /<key>CFBundleIconFile<\/key><string>AppIcon<\/string>/u);
	assert.deepEqual(
		await readFile(join(app, "Contents/Resources/AppIcon.icns")),
		await readFile(resolve(import.meta.dirname, "../../packages/rotom-computer-use/assets/macos/AppIcon.icns")),
	);
	execFileSync("codesign", ["--verify", "--strict", app]);
	const signature = spawnSync("codesign", ["-dv", "--verbose=4", app], { encoding: "utf8" });
	assert.equal(signature.status, 0);
	assert.ok(signature.stderr.includes("Signature=adhoc") && !signature.stderr.includes("Authority="), "public helper must not carry a personal certificate");
	const architectures = execFileSync("lipo", ["-archs", join(app, "Contents/MacOS/bridge")], { encoding: "utf8" }).trim().split(/\s+/u);
	assert.deepEqual(new Set(architectures), new Set(["arm64", "x86_64"]));
});

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "dev-agent-archive-test-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const thirdParty = join(root, "extensions/third-party");
	await mkdir(join(thirdParty, "vendor"), { recursive: true });
	const archives = Object.values(VERIFIED_THIRD_PARTY_PACKAGES).map((p) => p.archive).filter(Boolean);
	for (const name of ["package.json", "package-lock.json", ...archives]) await copyFile(join(source, name), join(thirdParty, name));
	// Package identity is enough for this focused contract; don't copy the entire
	// product or node_modules just to test a one-megabyte distribution archive.
	for (const [name, expected] of Object.entries(VERIFIED_THIRD_PARTY_PACKAGES)) {
		const directory = join(thirdParty, "node_modules", name);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "package.json"), JSON.stringify({ name, version: expected.version }));
	}
	return { root, thirdParty, archive: join(thirdParty, archiveName) };
}

test("relative locked archive works without the maintainer HOME", async (t) => {
	const { root, thirdParty } = await fixture(t);
	await verifyThirdPartyPackageContract(root);
	const lock = await readFile(join(thirdParty, "package-lock.json"), "utf8");
	assert.doesNotMatch(lock, /file:\/\/\/|\/Users\/|\/home\//u);
});

for (const scenario of ["missing", "bytes", "source", "file-symlink", "directory-symlink"]) {
	test(`locked archive rejects ${scenario}`, async (t) => {
		const { root, thirdParty, archive } = await fixture(t);
		if (scenario === "missing") await rm(archive);
		if (scenario === "bytes") await writeFile(archive, "not the reviewed package");
		if (scenario === "source") {
			const path = join(thirdParty, "package-lock.json");
			const lock = JSON.parse(await readFile(path, "utf8"));
			lock.packages["node_modules/pi-subagents"].resolved = "file:///tmp/unreviewed.tgz";
			await writeFile(path, JSON.stringify(lock));
		}
		if (scenario === "file-symlink") { await rename(archive, `${archive}.original`); await symlink(`${archive}.original`, archive); }
		if (scenario === "directory-symlink") {
			await rename(join(thirdParty, "vendor"), join(root, "outside"));
			await symlink(join(root, "outside"), join(thirdParty, "vendor"));
		}
		await assert.rejects(verifyThirdPartyPackageContract(root, { verifyArchives: true }), /archive.*(?:缺失|integrity|source|canonical)/u);
	});
}

test("the third-party lock keeps the Pi runtime as a peer instead of vendoring a second copy", async () => {
	const lock = JSON.parse(await readFile(join(source, "package-lock.json"), "utf8"));
	// The fork in runtime/pi provides these at launch. If they ever appear here, `npm ci` would
	// install a second Pi next to the product's own, which pack:release then embeds — that is the
	// tempting "fix" for a bare `npm ci` failing on the peers' `*` ranges, so it is locked out.
	const vendored = Object.keys(lock.packages).filter((path) => /^node_modules\/@earendil-works\//u.test(path));
	assert.deepEqual(vendored, []);
	const peers = Object.entries(lock.packages)
		.flatMap(([path, entry]) => Object.keys(entry.peerDependencies ?? {}).filter((name) => name.startsWith("@earendil-works/")))
		.sort();
	assert.ok(peers.length > 0, "the vendored packages still declare the runtime as a peer");
});
