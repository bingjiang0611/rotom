import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CuaDriverClient, createCuaDriverBackend } from "../src/platform/macos/cua-driver-backend.ts";
import { outlineNodeLabel, searchOutline, serializeOutline } from "../src/outline.ts";
import { platformBackendForRuntime } from "../src/platform/index.ts";
import { apiResult, createMockDaemon, spawnForSocket, toolError } from "./helpers/cua-driver-mock.ts";

async function startBackend(handler: Parameters<typeof createMockDaemon>[0]) {
	const daemon = await createMockDaemon(handler);
	const client = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: daemon.socketPath,
		spawnImpl: spawnForSocket(daemon.socketPath, undefined, daemon),
		requestTimeoutMs: 2_000,
	});
	const backend = createCuaDriverBackend(client);
	await client.start();
	return {
		backend,
		client,
		daemon,
		async close() {
			await client.close();
			await daemon.close();
		},
	};
}

// Finding 1: secure fields must never leak plaintext into the outline or search.
test("cua-driver outline blanks secure field value and labels and excludes them from search", async () => {
	const ctx = await startBackend((message) => {
		if (message.name === "get_window_state") {
			return apiResult({
				snapshot_id: "s00000001",
				window_id: 5,
				pid: 42,
				window_bounds: { x: 0, y: 0, width: 300, height: 200 },
				elements: [
					{ element_index: 0, element_token: "s00000001:0", role: "AXWindow", title: "Login" },
					{
						element_index: 1,
						parent_index: 0,
						element_token: "s00000001:1",
						role: "AXSecureTextField",
						subrole: "AXSecureTextField",
						title: "Password",
						label: "Password",
						description: "secret description",
						help: "secret help",
						placeholder: "secret placeholder",
						value: "hunter2",
					},
				],
			});
		}
		return apiResult({});
	});
	try {
		const look = await ctx.backend.observe({ target: { pid: 42, windowId: 5 }, readText: "auto", includeImage: false });
		const secureNode = look.parsedOutline!.nodes.find((node) => node.secure);
		assert.ok(secureNode, "secure marker survives the outline");
		assert.equal(secureNode.value, "");
		assert.equal(secureNode.title, "");
		assert.equal(secureNode.description, "");
		assert.equal(outlineNodeLabel(secureNode), "");
		assert.equal(searchOutline(look.parsedOutline!, "hunter2").length, 0);
		assert.equal(searchOutline(look.parsedOutline!, "secret").length, 0);
		assert.equal(JSON.stringify(serializeOutline(look.parsedOutline!)).includes("hunter2"), false);
	} finally {
		await ctx.close();
	}
});

// Finding 4: abort and daemon errors must not be reported as "window is gone".
test("waitFor gone propagates daemon errors and aborts instead of reporting the window missing", async () => {
	let listMode: "error" | "hang" = "error";
	const ctx = await startBackend((message) => {
		if (message.name === "get_window_state") return toolError("window_not_found", "window is gone");
		if (message.name === "list_windows") {
			if (listMode === "error") return { ok: false, error: "daemon exploded" };
			return undefined;
		}
		return apiResult({});
	});
	try {
		await assert.rejects(
			() => ctx.backend.waitFor({ pid: 42, windowId: 5, text: "hello", gone: true, timeoutMs: 300 }),
			/daemon exploded/,
		);
		listMode = "hang";
		const controller = new AbortController();
		const pending = ctx.backend.waitFor({ pid: 42, windowId: 5, text: "hello", gone: true, timeoutMs: 5_000 }, { signal: controller.signal });
		setTimeout(() => controller.abort(), 60);
		await assert.rejects(() => pending, /aborted/i);
	} finally {
		await ctx.close();
	}
});

// Finding 5: clipboard snapshots carry no plaintext, and restore skips a user change.
test("cua-driver clipboard snapshot stores only a digest and restore preserves user changes", async () => {
	let currentText = "top secret copy";
	const writes: Array<Record<string, unknown>> = [];
	const ctx = await startBackend((message) => {
		if (message.name === "clipboard_read") return apiResult({ text: currentText, types: ["public.utf8-plain-text"] });
		if (message.name === "clipboard_write") {
			writes.push(message.args ?? {});
			return apiResult({});
		}
		return apiResult({});
	});
	try {
		const snapshot = await ctx.backend.clipboardSnapshot();
		assert.equal(JSON.stringify(snapshot).includes("top secret copy"), false);
		assert.equal(JSON.stringify(snapshot).includes(Buffer.from("top secret copy").toString("base64")), false);
		await ctx.backend.clipboardRestore(snapshot);
		assert.deepEqual(writes, [{ text: "top secret copy" }]);

		writes.length = 0;
		currentText = "first";
		const second = await ctx.backend.clipboardSnapshot();
		currentText = "user copied this during the action";
		await ctx.backend.clipboardRestore(second);
		assert.deepEqual(writes, [], "a user clipboard change must not be overwritten");
	} finally {
		await ctx.close();
	}
});

// Finding 10: a throwing permission check shuts the daemon down before clearing cache.
test("ensureReady shuts the daemon down before clearing the cache when check_permissions throws", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cu-cua-ensure-ready-"));
	const log = join(dir, "daemon.log");
	const script = join(dir, "cua-driver");
	writeFileSync(script, `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const index = process.argv.indexOf("--socket");
const socketPath = process.argv[index + 1];
fs.appendFileSync(${JSON.stringify(log)}, "start " + process.pid + "\\n");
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
        fs.appendFileSync(${JSON.stringify(log)}, "shutdown-begin\\n");
        setTimeout(() => {
          socket.end(JSON.stringify({ ok: true, result: {} }) + "\\n");
          fs.appendFileSync(${JSON.stringify(log)}, "shutdown-end\\n");
          server.close();
        }, 120);
        continue;
      }
      if (message.name === "check_permissions") {
        socket.write(JSON.stringify({ ok: false, error: "permission probe exploded" }) + "\\n");
        continue;
      }
      const structuredContent = message.name === "list_apps" ? { apps: [{ name: "Fixture", bundle_id: "com.example.fixture", pid: 9, running: true, active: true }] } : {};
      socket.write(JSON.stringify({ ok: true, result: { structuredContent, content: [] } }) + "\\n");
    }
  });
});
server.listen(socketPath, () => process.stderr.write("Cua Driver daemon listening on " + socketPath + "\\n"));
`);
	chmodSync(script, 0o700);
	const previousBackend = process.env.PI_COMPUTER_USE_BACKEND;
	const previousBinary = process.env.PI_COMPUTER_USE_CUA_DRIVER;
	process.env.PI_COMPUTER_USE_BACKEND = "cua-driver";
	process.env.PI_COMPUTER_USE_CUA_DRIVER = script;
	const backend = platformBackendForRuntime("darwin");
	try {
		await assert.rejects(
			() => backend.ensureReady({} as any, { lastPermissionCheckAt: 0 }),
			/permission probe exploded/,
		);
		const afterThrow = readFileSync(log, "utf8");
		assert.match(afterThrow, /shutdown-begin[\s\S]*shutdown-end/, "shutdown finished before ensureReady rejected");
		const apps = await backend.listApps();
		assert.equal(apps.length, 1);
		const starts = readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("start "));
		assert.equal(starts.length, 2, "the cache was cleared after shutdown so a fresh daemon starts");
	} finally {
		await backend.shutdown?.();
		if (previousBackend === undefined) delete process.env.PI_COMPUTER_USE_BACKEND;
		else process.env.PI_COMPUTER_USE_BACKEND = previousBackend;
		if (previousBinary === undefined) delete process.env.PI_COMPUTER_USE_CUA_DRIVER;
		else process.env.PI_COMPUTER_USE_CUA_DRIVER = previousBinary;
		rmSync(dir, { recursive: true, force: true });
	}
});
