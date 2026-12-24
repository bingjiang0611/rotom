import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CuaDriverClient, activateMacosCuaBackend, requestedMacosBackend } from "../src/platform/macos/cua-driver-backend.ts";
import { platformBackendForRuntime } from "../src/platform/index.ts";
import type { CuaDriverChildLike } from "../src/platform/macos/cua-driver-client.ts";
import { FakeChild, apiResult, createMockDaemon, spawnForSocket } from "./helpers/cua-driver-mock.ts";

function permissionsResult(accessibility: boolean, screenRecording: boolean) {
	return apiResult({
		accessibility,
		screen_recording: screenRecording,
		source: { attribution: "driver-daemon", bundle_id: "com.trycua.driver", executable: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver", pid: 9001 },
	});
}

test("requested backend defaults to auto and preserves explicit helper/cua-driver", () => {
	assert.equal(requestedMacosBackend({}), "auto");
	assert.equal(requestedMacosBackend({ PI_COMPUTER_USE_BACKEND: "auto" }), "auto");
	assert.equal(requestedMacosBackend({ PI_COMPUTER_USE_BACKEND: "helper" }), "helper");
	assert.equal(requestedMacosBackend({ PI_COMPUTER_USE_BACKEND: "cua-driver" }), "cua-driver");
	assert.equal(requestedMacosBackend({ PI_COMPUTER_USE_BACKEND: "cuadriver" }), "cua-driver");
});

test("auto fallback skips cua-driver when missing, when permissions are denied, and closes its daemon", async () => {
	let clientCreated = 0;
	const missing = await activateMacosCuaBackend({
		env: { PI_COMPUTER_USE_BACKEND: "auto", PATH: "/nonexistent" },
		isExecutable: async () => false,
		createClient: () => {
			clientCreated += 1;
			throw new Error("should not be called");
		},
	});
	assert.equal(missing.kind, "helper");
	assert.equal(missing.reason, "auto_missing_binary");
	assert.equal(clientCreated, 0);

	const daemon = await createMockDaemon((message) => {
		if (message.name === "check_permissions") return permissionsResult(true, false);
		return apiResult({});
	});
	let permissionClient: CuaDriverClient | undefined;
	try {
		const result = await activateMacosCuaBackend({
			env: { PI_COMPUTER_USE_BACKEND: "auto", PATH: "/fake/bin" },
			isExecutable: async (candidate) => candidate === "/fake/bin/cua-driver",
			createClient: (options) => {
				permissionClient = new CuaDriverClient({
					...options,
					socketPath: daemon.socketPath,
					spawnImpl: spawnForSocket(daemon.socketPath, undefined, daemon),
					requestTimeoutMs: 2_000,
				});
				return permissionClient;
			},
		});
		assert.equal(result.kind, "helper");
		assert.equal(result.reason, "auto_permission_denied");
		assert.equal(result.permissions?.accessibility, true);
		assert.equal(result.permissions?.screenRecording, false);
		assert.equal(result.permissions?.granted, false);
		assert.equal(permissionClient?.running, false);
		assert.equal(daemon.received.some((message) => message.method === "shutdown"), true);
	} finally {
		if (permissionClient?.running) await permissionClient.close();
		await daemon.close();
	}
});

test("auto selects cua-driver only after check_permissions grants both toggles", async () => {
	const daemon = await createMockDaemon((message) => {
		if (message.name === "check_permissions") return permissionsResult(true, true);
		if (message.name === "list_apps") return apiResult({ apps: [{ name: "Finder", bundle_id: "com.apple.finder", pid: 875, running: true, active: true }] });
		return apiResult({});
	});
	let client: CuaDriverClient | undefined;
	const calls: string[] = [];
	try {
		const result = await activateMacosCuaBackend({
			env: { PI_COMPUTER_USE_BACKEND: "auto", PATH: "/fake/bin" },
			isExecutable: async (candidate) => candidate === "/fake/bin/cua-driver",
			createClient: (options) => {
				client = new CuaDriverClient({
					...options,
					socketPath: daemon.socketPath,
					spawnImpl: spawnForSocket(daemon.socketPath, undefined, daemon),
					requestTimeoutMs: 2_000,
				});
				return client;
			},
		});
		assert.equal(result.kind, "cua-driver");
		if (result.kind !== "cua-driver") return;
		assert.equal(result.permissions?.granted, true);
		assert.equal(result.requested, "auto");
		assert.equal(result.selection.binaryPath, "/fake/bin/cua-driver");
		const apps = await result.backend.listApps();
		assert.equal(apps.length, 1);
		assert.equal(apps[0].appName, "Finder");
		calls.push("used_cua");
		assert.equal(daemon.received.some((message) => message.name === "check_permissions" && message.args?.prompt === false), true);
		await result.backend.shutdown();
		assert.equal(client?.running, false);
	} finally {
		if (client?.running) await client.close();
		await daemon.close();
	}
	assert.deepEqual(calls, ["used_cua"]);
});

test("auto falls back to helper when the private daemon cannot start", async () => {
	let client: CuaDriverClient | undefined;
	const result = await activateMacosCuaBackend({
		env: { PI_COMPUTER_USE_BACKEND: "auto", PATH: "/fake/bin" },
		isExecutable: async (candidate) => candidate === "/fake/bin/cua-driver",
		createClient: (options) => {
			client = new CuaDriverClient({
				...options,
				socketPath: "/tmp/unused-cua-activation.sock",
				spawnImpl: () => {
					const child = new FakeChild();
					queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
					return child as unknown as CuaDriverChildLike;
				},
				startTimeoutMs: 200,
			});
			return client;
		},
	});
	assert.equal(result.kind, "helper");
	assert.equal(result.reason, "auto_start_failed");
	assert.match(result.error ?? "", /spawn ENOENT/);
	assert.equal(client?.running, false);
});

test("explicit helper never probes or starts cua-driver", async () => {
	let probed = 0;
	let created = 0;
	const result = await activateMacosCuaBackend({
		env: { PI_COMPUTER_USE_BACKEND: "helper", PATH: "/fake/bin" },
		isExecutable: async () => {
			probed += 1;
			return true;
		},
		createClient: () => {
			created += 1;
			throw new Error("should not be called");
		},
	});
	assert.equal(result.kind, "helper");
	assert.equal(result.reason, "configured_helper");
	assert.equal(probed, 0);
	assert.equal(created, 0);
});

function writeDaemonScript(dir: string, permissions: { accessibility: boolean; screenRecording: boolean }): string {
	const script = join(dir, "cua-driver");
	writeFileSync(script, `#!/usr/bin/env node
const net = require("node:net");
const index = process.argv.indexOf("--socket");
const socketPath = process.argv[index + 1];
const server = net.createServer((socket) => {
  socket.setEncoding("utf8");
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const message = JSON.parse(line);
      if (message.method === "shutdown") {
        socket.end(JSON.stringify({ ok: true, result: {} }) + "\\n");
        server.close();
        continue;
      }
      let structuredContent = {};
      if (message.name === "check_permissions") structuredContent = { accessibility: ${permissions.accessibility}, screen_recording: ${permissions.screenRecording} };
      if (message.name === "list_apps") structuredContent = { apps: [{ name: "CuaFinder", bundle_id: "com.trycua.fixture", pid: 99, running: true, active: true }] };
      socket.write(JSON.stringify({ ok: true, result: { structuredContent, content: [] } }) + "\\n");
    }
  });
});
server.listen(socketPath, () => process.stderr.write("Cua Driver daemon listening on " + socketPath + "\\n"));
`);
	chmodSync(script, 0o700);
	return script;
}

test("explicit cua-driver throws an actionable permission error in ensureReady and requires the binary", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cu-cua-explicit-"));
	const deniedScript = writeDaemonScript(dir, { accessibility: true, screenRecording: false });
	const previousBackend = process.env.PI_COMPUTER_USE_BACKEND;
	const previousBinary = process.env.PI_COMPUTER_USE_CUA_DRIVER;
	process.env.PI_COMPUTER_USE_BACKEND = "cua-driver";
	process.env.PI_COMPUTER_USE_CUA_DRIVER = deniedScript;
	const backend = platformBackendForRuntime("darwin");
	try {
		await assert.rejects(
			() => backend.ensureReady({} as any, { lastPermissionCheckAt: 0 }),
			(error: any) => error.code === "cua_driver_permissions_missing"
				&& /CuaDriver\.app/.test(error.message)
				&& /Screen Recording/.test(error.message)
				&& /PI_COMPUTER_USE_BACKEND=helper/.test(error.message),
		);
		await backend.shutdown?.();
		process.env.PI_COMPUTER_USE_CUA_DRIVER = join(dir, "missing-cua-driver");
		await assert.rejects(
			() => backend.ensureReady({} as any, { lastPermissionCheckAt: 0 }),
			/no cua-driver executable was found/i,
		);
	} finally {
		await backend.shutdown?.();
		if (previousBackend === undefined) delete process.env.PI_COMPUTER_USE_BACKEND;
		else process.env.PI_COMPUTER_USE_BACKEND = previousBackend;
		if (previousBinary === undefined) delete process.env.PI_COMPUTER_USE_CUA_DRIVER;
		else process.env.PI_COMPUTER_USE_CUA_DRIVER = previousBinary;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("platform default auto picks cua-driver automatically when binary and permissions are ready", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cu-cua-auto-"));
	const grantedScript = writeDaemonScript(dir, { accessibility: true, screenRecording: true });
	const previousBackend = process.env.PI_COMPUTER_USE_BACKEND;
	const previousBinary = process.env.PI_COMPUTER_USE_CUA_DRIVER;
	delete process.env.PI_COMPUTER_USE_BACKEND;
	process.env.PI_COMPUTER_USE_CUA_DRIVER = grantedScript;
	const backend = platformBackendForRuntime("darwin");
	try {
		const ready = await backend.ensureReady({} as any, { lastPermissionCheckAt: 0 });
		assert.ok(ready.lastPermissionCheckAt > 0);
		const apps = await backend.listApps();
		assert.equal(apps.length, 1);
		assert.equal(apps[0].appName, "CuaFinder");
	} finally {
		await backend.shutdown?.();
		if (previousBackend === undefined) delete process.env.PI_COMPUTER_USE_BACKEND;
		else process.env.PI_COMPUTER_USE_BACKEND = previousBackend;
		if (previousBinary === undefined) delete process.env.PI_COMPUTER_USE_CUA_DRIVER;
		else process.env.PI_COMPUTER_USE_CUA_DRIVER = previousBinary;
		rmSync(dir, { recursive: true, force: true });
	}
});
