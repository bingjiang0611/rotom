// Read-only runtime witness: schema, timeout degradation and redaction.
//
// The witness is evidence, so the tests here are about what it refuses to claim: a
// degraded or unavailable component must keep the derived state out of `ready`, an
// unanswerable probe must become `unknown` instead of a guess, and free text or a local
// path must never reach the JSON.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { VERIFIED_THIRD_PARTY_PACKAGES } from "./product-config.mjs";
import {
	collectRuntimeWitnessV1,
	deriveRuntimeWitnessV1,
	probeBrowserNativeHostV1,
	probeBrowserRelayV1,
	probeComputerUseHelperV1,
	probeComputerUseInstallV1,
	probeNodeRuntimeV1,
	probePiIdentityV1,
	probeSystemPermissionsV1,
	RUNTIME_WITNESS_SCHEMA_V1,
	sanitizeProbeV1,
} from "./runtime-witness.mjs";

const workspace = await mkdtemp(join(tmpdir(), "rotom-runtime-witness-"));
const ok = { status: "ok" };
const degraded = { status: "degraded" };
const unavailable = { status: "unavailable" };
const unknown = { status: "unknown" };
const runtimeProbes = (overrides = {}) => ({
	pi_identity: ok,
	node_runtime: ok,
	browser_native_host: ok,
	computer_use_install: ok,
	browser_relay: ok,
	computer_use_helper: ok,
	system_permissions: ok,
	...overrides,
});

test("witness: static_ok and runtime_state stay separate questions", () => {
	assert.equal(RUNTIME_WITNESS_SCHEMA_V1, "rotom-runtime-witness/v1");
	const ready = deriveRuntimeWitnessV1({ scope: "runtime", probes: runtimeProbes() });
	assert.equal(ready.schema, RUNTIME_WITNESS_SCHEMA_V1);
	assert.equal(ready.static_ok, true);
	assert.equal(ready.runtime_state, "ready");
	// A working relay cannot hide an incomplete install.
	const staleInstall = deriveRuntimeWitnessV1({ scope: "runtime", probes: runtimeProbes({ computer_use_install: unavailable }) });
	assert.equal(staleInstall.static_ok, false);
	assert.equal(staleInstall.runtime_state, "unavailable");
	const degradedRuntime = deriveRuntimeWitnessV1({ scope: "runtime", probes: runtimeProbes({ system_permissions: degraded }) });
	assert.equal(degradedRuntime.runtime_state, "degraded");
	assert.notEqual(degradedRuntime.runtime_state, "ready");
	// One unanswered probe is unknown, never green.
	assert.equal(deriveRuntimeWitnessV1({ scope: "runtime", probes: runtimeProbes({ browser_relay: unknown }) }).runtime_state, "unknown");
	// Worst wins, regardless of probe order.
	assert.equal(deriveRuntimeWitnessV1({ scope: "runtime", probes: runtimeProbes({ browser_native_host: degraded, browser_relay: unavailable }) }).runtime_state, "unavailable");
	// The browser scope is a strict subset: registration plus live connectivity.
	const browser = deriveRuntimeWitnessV1({ scope: "browser", probes: { browser_native_host: ok, browser_relay: unavailable } });
	assert.equal(browser.scope, "browser");
	assert.equal(browser.static_ok, true);
	assert.equal(browser.runtime_state, "unavailable");
	assert.throws(() => deriveRuntimeWitnessV1({ scope: "runtime", probes: { node_runtime: ok } }), /missing probe/u);
});

test("witness: a probe is a closed vocabulary, so no free text can leak through it", () => {
	assert.deepEqual(sanitizeProbeV1({ status: "degraded", detail: "registration-stale" }), { status: "degraded", detail: "registration-stale" });
	assert.deepEqual(sanitizeProbeV1({ status: "degraded", detail: "/Users/example/.ssh/id_rsa" }), { status: "degraded" });
	assert.deepEqual(sanitizeProbeV1({ status: "page said: user@example.com", detail: "x" }), { status: "unknown" });
	assert.deepEqual(sanitizeProbeV1({ status: "ok", protocol: 11 }), { status: "ok", protocol: 11 });
	assert.deepEqual(sanitizeProbeV1({ status: "ok", protocol: Number.NaN }), { status: "ok" });
});

test("witness: Node floor is a static property, not a live probe", () => {
	assert.deepEqual(probeNodeRuntimeV1({ nodeVersion: "24.18.0" }), ok);
	assert.deepEqual(probeNodeRuntimeV1({ nodeVersion: "26.0.1" }), ok);
	assert.deepEqual(probeNodeRuntimeV1({ nodeVersion: "22.11.0" }), { status: "unavailable", detail: "unsupported-node" });
	assert.deepEqual(probeNodeRuntimeV1({ nodeVersion: "not-a-version" }), { status: "unknown", detail: "malformed-version" });
});

test("witness: native host probe separates registration state and never waits forever", async () => {
	const makeInstaller = async (name, body) => {
		const path = join(workspace, `${name}.mjs`);
		await writeFile(path, body);
		return path;
	};
	const installed = await makeInstaller("installed", 'process.stdout.write(JSON.stringify({ status: "installed", installed: true }));');
	assert.deepEqual(await probeBrowserNativeHostV1({ installerPath: installed, home: workspace, timeoutMs: 500 }), ok);
	const stale = await makeInstaller("stale", 'process.stdout.write(JSON.stringify({ status: "uninstalled", registrationValid: true }));');
	assert.deepEqual(await probeBrowserNativeHostV1({ installerPath: stale, home: workspace, timeoutMs: 500 }), { status: "degraded", detail: "registration-stale" });
	const absent = await makeInstaller("absent", 'process.stdout.write("{}");');
	assert.deepEqual(await probeBrowserNativeHostV1({ installerPath: absent, home: workspace, timeoutMs: 500 }), { status: "unavailable", detail: "not-registered" });
	const garbage = await makeInstaller("garbage", 'process.stdout.write("not json");');
	assert.deepEqual(await probeBrowserNativeHostV1({ installerPath: garbage, home: workspace, timeoutMs: 500 }), { status: "unknown", detail: "probe-failed" });
	const hanging = await makeInstaller("hanging", "setTimeout(() => {}, 30_000);");
	const started = Date.now();
	assert.deepEqual(await probeBrowserNativeHostV1({ installerPath: hanging, home: workspace, timeoutMs: 200 }), { status: "unknown", detail: "timeout" });
	assert.ok(Date.now() - started < 5_000, "a hanging probe must be cut off, not awaited");
	// Output is never echoed: a probe that prints a path must not surface it.
	const leaky = await makeInstaller("leaky", 'process.stdout.write(JSON.stringify({ installed: false, extensionDir: "/Users/example/secret" }));');
	assert.deepEqual(await probeBrowserNativeHostV1({ installerPath: leaky, home: workspace, timeoutMs: 500 }), { status: "unavailable", detail: "not-registered" });
});

test("witness: relay probe reports a socket accept, and a missing socket is unavailable", async () => {
	assert.deepEqual(await probeBrowserRelayV1({ socketPath: join(workspace, "missing.sock"), timeoutMs: 300 }), { status: "unavailable", detail: "relay-unreachable" });
	const socketPath = join(workspace, "relay.sock");
	const server = createServer((socket) => socket.destroy());
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		assert.deepEqual(await probeBrowserRelayV1({ socketPath, timeoutMs: 1_000 }), ok);
	}
	finally { await new Promise((resolve) => server.close(resolve)); }
});

test("witness: Computer Use install identity and installed macOS helper bundle", async () => {
	const root = join(workspace, "product");
	const packageRoot = join(root, "extensions/third-party/node_modules/@injaneity/pi-computer-use");
	const bundledApp = join(packageRoot, "prebuilt/macos/universal/pi-computer-use.app");
	await mkdir(join(packageRoot, "src/platform/macos"), { recursive: true });
	await mkdir(join(bundledApp, "Contents/MacOS"), { recursive: true });
	const plistBytes = "<plist>0.5.1</plist>\n";
	const bridgeBytes = Buffer.from("prebuilt-bridge-v11");
	await writeFile(join(bundledApp, "Contents/Info.plist"), plistBytes);
	await writeFile(join(bundledApp, "Contents/MacOS/bridge"), bridgeBytes);
	// The fixture must track the pinned identity: a stale literal here would have to be
	// edited on every archive bump, and would silently test the wrong comparison.
	const pinnedVersion = VERIFIED_THIRD_PARTY_PACKAGES["@injaneity/pi-computer-use"].version;
	await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@injaneity/pi-computer-use", version: pinnedVersion }));
	await writeFile(join(packageRoot, "src/platform/macos/helper.ts"), "export const HELPER_PROTOCOL_VERSION = 11;\n");
	assert.deepEqual(await probeComputerUseInstallV1({ root, timeoutMs: 500 }), ok);

	// Missing installed helper must report unavailable, never green from static source alone.
	const missingApp = join(workspace, "missing-helper.app");
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [missingApp], platform: "darwin", timeoutMs: 500 }), { status: "unavailable", detail: "helper-not-installed", protocol: 11 });
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [missingApp], platform: "linux", timeoutMs: 500 }), { status: "unknown", detail: "platform-unverified", protocol: 11 });

	// Installed helper matching bundled bytes and Info.plist reports ok.
	const installedApp = join(workspace, "installed-helper.app");
	await mkdir(join(installedApp, "Contents/MacOS"), { recursive: true });
	await writeFile(join(installedApp, "Contents/Info.plist"), plistBytes);
	await writeFile(join(installedApp, "Contents/MacOS/bridge"), bridgeBytes);
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [installedApp], platform: "darwin", timeoutMs: 500 }), { status: "ok", protocol: 11 });

	// Resigned helper with matching source.sha256 stamp also reports ok; stale bytes degrade.
	await writeFile(join(installedApp, "Contents/MacOS/bridge"), Buffer.from("resigned-bridge-bytes"));
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [installedApp], platform: "darwin", timeoutMs: 500 }), { status: "degraded", detail: "helper-stale", protocol: 11 });
	await mkdir(join(installedApp, "Contents/Resources"), { recursive: true });
	await writeFile(join(installedApp, "Contents/Resources/source.sha256"), `${createHash("sha256").update(bridgeBytes).digest("hex")}\n`);
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [installedApp], platform: "darwin", timeoutMs: 500 }), { status: "ok", protocol: 11 });

	// Symlink helper bundle is refused as unreadable.
	const symlinkApp = join(workspace, "symlink-helper.app");
	await symlink(installedApp, symlinkApp);
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [symlinkApp], platform: "darwin", timeoutMs: 500 }), { status: "degraded", detail: "helper-unreadable", protocol: 11 });

	await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "@injaneity/pi-computer-use", version: "0.5.1-rotom.9" }));
	assert.deepEqual(await probeComputerUseInstallV1({ root, timeoutMs: 500 }), { status: "unavailable", detail: "version-mismatch" });
	await writeFile(join(packageRoot, "src/platform/macos/helper.ts"), "export const HELPER_PROTOCOL_VERSION = 'eleven';\n");
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [installedApp], platform: "darwin", timeoutMs: 500 }), { status: "unknown", detail: "declared-protocol-unreadable" });
	await writeFile(join(packageRoot, "src/platform/macos/helper.ts"), "export const HELPER_PROTOCOL_VERSION = 0;\n");
	assert.deepEqual(await probeComputerUseHelperV1({ root, helperAppPaths: [installedApp], platform: "darwin", timeoutMs: 500 }), { status: "unknown", detail: "declared-protocol-invalid" });
	assert.deepEqual(await probeComputerUseInstallV1({ root: join(workspace, "absent"), timeoutMs: 500 }), { status: "unavailable", detail: "missing" });
});

test("witness: permissions query system TCC for both Accessibility and Screen Recording", async () => {
	// Non-macOS reports platform-unverified without touching sqlite3.
	assert.deepEqual(await probeSystemPermissionsV1({ platform: "linux", timeoutMs: 500 }), { status: "unknown", detail: "platform-unverified" });
	// Unreadable database stays unknown, never "granted".
	assert.deepEqual(await probeSystemPermissionsV1({ platform: "darwin", databasePath: join(workspace, "missing-tcc.db"), timeoutMs: 1_000 }), { status: "unknown", detail: "tcc-unreadable" });
	// Fixture sqlite3 records the target DB path so we prove the default is system TCC.db.
	const seenPathFile = join(workspace, "tcc-seen-path.txt");
	const fakeSqlite = join(workspace, "sqlite3-fake");
	await writeFile(fakeSqlite, `#!/bin/sh\nprintf '%s' "$2" > '${seenPathFile}'\nprintf '2\\n'\n`);
	await chmod(fakeSqlite, 0o755);
	assert.deepEqual(await probeSystemPermissionsV1({ platform: "darwin", timeoutMs: 1_000, sqlite: fakeSqlite }), ok);
	const { readFile } = await import("node:fs/promises");
	assert.equal(await readFile(seenPathFile, "utf8"), "/Library/Application Support/com.apple.TCC/TCC.db");
	// Only 1 of 2 services granted (e.g. Accessibility without Screen Recording) is degraded.
	await writeFile(fakeSqlite, "#!/bin/sh\nprintf '1\\n'\n");
	assert.deepEqual(await probeSystemPermissionsV1({ platform: "darwin", timeoutMs: 1_000, sqlite: fakeSqlite }), { status: "degraded", detail: "permission-not-granted" });
	await writeFile(fakeSqlite, "#!/bin/sh\nprintf '0\\n'\n");
	assert.deepEqual(await probeSystemPermissionsV1({ platform: "darwin", timeoutMs: 1_000, sqlite: fakeSqlite }), { status: "degraded", detail: "permission-not-granted" });
	await writeFile(fakeSqlite, "#!/bin/sh\nexit 1\n");
	assert.deepEqual(await probeSystemPermissionsV1({ platform: "darwin", timeoutMs: 1_000, sqlite: fakeSqlite }), { status: "unknown", detail: "tcc-unreadable" });
});

test("witness: a source tree that is not an install reports unavailable instead of throwing", async () => {
	const probe = await probePiIdentityV1({ root: join(workspace, "not-a-product"), timeoutMs: 1_000 });
	assert.equal(probe.status, "unavailable");
});

test("witness: the collected summary is bounded, path-free and honest about unknown", async () => {
	const root = join(workspace, "collect");
	await mkdir(root, { recursive: true });
	const witness = await collectRuntimeWitnessV1({ root, home: join(workspace, "empty-home"), socketPath: join(workspace, "absent.sock"), timeoutMs: 400 });
	assert.equal(witness.schema, RUNTIME_WITNESS_SCHEMA_V1);
	assert.equal(witness.scope, "runtime");
	assert.equal(typeof witness.static_ok, "boolean");
	assert.ok(["ready", "degraded", "unavailable", "unknown"].includes(witness.runtime_state));
	assert.equal(witness.static_ok, false);
	assert.notEqual(witness.runtime_state, "ready");
	const serialized = JSON.stringify(witness);
	assert.ok(Buffer.byteLength(serialized, "utf8") < 4_096, "witness must stay small enough to attach");
	for (const leaked of [workspace, "/Users/", "/home/", "Library/Application Support", "/tmp/"]) assert.ok(!serialized.includes(leaked), `witness leaked ${leaked}`);
	for (const probe of Object.values(witness.probes)) assert.ok(["ok", "degraded", "unavailable", "unknown"].includes(probe.status));
});

test("witness CLI runs when invoked through a symlinked path", async () => {
	const scriptReal = fileURLToPath(new URL("./runtime-witness.mjs", import.meta.url));
	const linkPath = join(workspace, "witness-link.mjs");
	await symlink(scriptReal, linkPath);
	const stdout = await new Promise((resolve, reject) => {
		execFile(process.execPath, [linkPath, "--root", join(workspace, "absent-root")], { timeout: 5_000, encoding: "utf8" }, (error, out) => error ? reject(error) : resolve(out));
	});
	const parsed = JSON.parse(stdout);
	assert.equal(parsed.schema, RUNTIME_WITNESS_SCHEMA_V1);
	assert.equal(parsed.static_ok, false);
});

test.after(async () => { await rm(workspace, { recursive: true, force: true }); });