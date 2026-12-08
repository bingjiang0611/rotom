import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { helperUnreachableError } from "./helper-permissions.mjs";
import { updateHelper, synchronizeHelper, setupHelper } from "./update-helper.mjs";

test("public helper command routes without starting Pi and inherits the signing identity", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "rotom-helper-routing-")));
	try {
		await mkdir(join(root, "bin"));
		await mkdir(join(root, "runtime"));
		await copyFile(new URL("../bin/rotom-launcher", import.meta.url), join(root, "bin/rotom-launcher"));
		await writeFile(join(root, "runtime/update-helper.mjs"), 'console.log(JSON.stringify({args:process.argv.slice(2),identity:process.env.PI_COMPUTER_USE_CODESIGN_IDENTITY}));');
		const result = spawnSync("/bin/sh", [join(root, "bin/rotom-launcher"), "helper", "update"], {
			encoding: "utf8", env: { ...process.env, ROTOM_NODE: process.execPath, PI_COMPUTER_USE_CODESIGN_IDENTITY: "Fixture Identity" },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { args: ["update"], identity: "Fixture Identity" });
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("helper update verifies the installed contract and dispatches only the explicit updater", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "rotom-helper-command-")));
	const pkg = join(root, "extensions/third-party/node_modules/@injaneity/pi-computer-use");
	try {
		for (const file of ["scripts/setup-helper.mjs", "scripts/setup-helper-common.mjs", "scripts/setup-helper-signing.mjs", "scripts/setup-helper-release.mjs", "scripts/helper-update.mjs", "scripts/macos-sources.mjs", "src/constants/helper-update.mjs", "src/platform/macos/helper-path.mjs"]) {
			const full = join(pkg, file);
			await mkdir(join(full, ".."), { recursive: true });
			await writeFile(full, "// fixture, never executed\n");
		}
		let verified = false;
		let dispatches = 0;
		const deps = {
			verify: async value => { assert.equal(value, root); verified = true; },
			run: (executable, args, options) => {
				assert.equal(verified, true);
				assert.equal(executable, process.execPath);
				assert.deepEqual(args, [join(pkg, "scripts/setup-helper.mjs"), "--update"]);
				assert.equal(options.stdio, "inherit");
				dispatches++;
				return { status: 0 };
			},
		};
		assert.equal(await updateHelper(root, ["update"], deps), 0);
		assert.equal(dispatches, 1);
		let synchronized = 0;
		const automaticDeps = { ...deps, platform: "darwin", run: (_executable, args) => {
			assert.deepEqual(args, [join(pkg, "scripts/setup-helper.mjs"), "--update", "--automatic"]);
			synchronized++; return { status: 0 };
		} };
		await synchronizeHelper(root, automaticDeps);
		assert.equal(synchronized, 1);
		await synchronizeHelper(root, { ...automaticDeps, platform: "linux", verify: () => assert.fail("non-Mac must not inspect helper"), run: () => assert.fail("non-Mac must not dispatch") });
		await assert.rejects(synchronizeHelper(root, { ...automaticDeps, run: () => ({ status: 1 }) }), /synchronization was not verified/);
		await assert.rejects(updateHelper(root, ["update", "--force"], deps), /Usage:[\s\S]*询问是否停止旧 helper.*默认否/);
		await assert.rejects(updateHelper(root, ["update"], { ...deps, verify: async () => { throw new Error("bad identity"); } }), /bad identity/);
		for (const name of ["scripts/helper-update.mjs", "scripts/setup-helper-common.mjs", "scripts/setup-helper-signing.mjs", "scripts/setup-helper-release.mjs", "src/platform/macos/helper-path.mjs"]) {
			const file = join(pkg, name);
			await rm(file);
			await symlink(join(pkg, "scripts/setup-helper.mjs"), file);
			await assert.rejects(updateHelper(root, ["update"], deps), /trusted regular file/);
			assert.equal(dispatches, 1);
			await rm(file);
			await writeFile(file, "// fixture, never executed\n");
		}
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("helper setup routes from the public command without starting Pi", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "rotom-helper-setup-route-")));
	try {
		await mkdir(join(root, "bin"));
		await mkdir(join(root, "runtime"));
		await copyFile(new URL("../bin/rotom-launcher", import.meta.url), join(root, "bin/rotom-launcher"));
		await writeFile(join(root, "runtime/update-helper.mjs"), 'console.log(JSON.stringify({args:process.argv.slice(2)}));');
		const result = spawnSync("/bin/sh", [join(root, "bin/rotom-launcher"), "helper", "setup", "--check"], {
			encoding: "utf8", env: { ...process.env, ROTOM_NODE: process.execPath },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { args: ["setup", "--check"] });
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("helper setup is macOS-only, read-only with --check, and never guesses an argument", async () => {
	const lines = [];
	const output = (line) => lines.push(line);
	await assert.rejects(setupHelper(["setup"], { platform: "linux", client: {} , output }), /只在 macOS 上可用/);
	await assert.rejects(setupHelper(["setup", "--force"], { platform: "darwin", client: {}, output }), /Usage:/);
	await assert.rejects(setupHelper([], { platform: "darwin", client: {}, output }), /Usage:/);

	let written = 0;
	const granted = { async status() { return { accessibility: true, screenRecording: true }; }, socketPath: "/tmp/x.sock" };
	assert.equal(await setupHelper(["setup", "--check"], { client: granted, output }), 0);
	assert.match(lines.at(-1), /辅助功能：已授予；屏幕录制：已授予/);

	const missing = {
		calls: [],
		socketPath: "/tmp/x.sock",
		async status() { return { accessibility: true, screenRecording: false }; },
		async running() { this.calls.push("running"); return true; },
		async restart() { this.calls.push("restart"); },
		async register() { this.calls.push("register"); written++; },
		async openPane(kind) { this.calls.push(`pane:${kind}`); written++; },
		async resetGrants(kinds) { this.calls.push(`reset:${kinds.join(",")}`); written++; return "com.injacency.fixture"; },
		async bundleId() { return "com.injacency.fixture"; },
	};
	assert.equal(await setupHelper(["setup", "--check"], { client: missing, output }), 1);
	assert.equal(written, 0, "--check must not write");
	assert.match(lines.at(-1), /屏幕录制：缺失/);
	assert.equal(await setupHelper(["setup"], { client: missing, output, timeoutMs: 0 }), 1);
	assert.deepEqual(missing.calls, ["running", "restart", "reset:screenRecording", "restart", "register", "pane:screenRecording"]);
	assert.equal(lines.some((line) => line.includes("隐私与安全性 → 屏幕录制")), true);
	assert.match(lines.at(-1), /仍缺少授权：屏幕录制/);

	const dead = {
		socketPath: "/tmp/x.sock",
		async status() { throw helperUnreachableError("/tmp/x.sock"); },
		async running() { return true; },
		async launch() { throw helperUnreachableError("/tmp/x.sock"); },
	};
	const before = lines.length;
	assert.equal(await setupHelper(["setup"], { client: dead, output, timeoutMs: 0 }), 1);
	const deadLines = lines.slice(before);
	assert.match(deadLines.at(-1), /没有响应/);
	assert.equal(deadLines.some((line) => line.includes("已就绪") || line.includes("仍缺少授权")), false);
});
