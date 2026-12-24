import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CuaDriverClient, createCuaDriverBackend, type CuaDriverChildLike } from "../src/platform/macos/cua-driver-backend.ts";
import { platformBackendForRuntime } from "../src/platform/index.ts";
import { FakeChild, actRequest, apiResult, createMockDaemon, spawnForSocket, toolError } from "./helpers/cua-driver-mock.ts";


test("backend maps real snake_case tool payloads for apps, roots, frontmost, observe, actions, focus and launch", async () => {
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	const daemon = await createMockDaemon((message) => {
		const name = message.name ?? "";
		const args = message.args ?? {};
		calls.push({ name, args });
		switch (name) {
			case "list_apps":
				return apiResult({ apps: [
					{ name: "Scry", bundle_id: "com.scry.app", pid: 858, running: true, active: false },
					{ name: "Finder", bundle_id: "com.apple.finder", pid: 875, running: true, active: true },
					{ name: "Installed Only", bundle_id: "com.example.installed", pid: null, running: false, active: false },
				] });
			case "list_windows": {
				if (args.pid === 875) return apiResult({ windows: [{ app_name: "Finder", title: "Documents", pid: 875, window_id: 10, layer: 0, is_on_screen: true, z_index: 3, bounds: { x: 10, y: 20, width: 800, height: 600 } }] });
				return apiResult({ windows: [
					{ app_name: "Scry", title: "Scry", pid: 858, window_id: 81, layer: 0, is_on_screen: true, z_index: 5, bounds: { x: 320, y: 36, width: 1280, height: 880 }, space_ids: [1], current_space_id: 1, on_current_space: true },
					{ app_name: "Scry", title: "Menu", pid: 858, window_id: 82, layer: 25, is_on_screen: true, z_index: 9, bounds: { x: 0, y: 0, width: 10, height: 10 } },
				] });
			}
			case "get_window_state":
				return {
					ok: true,
					result: {
						content: [
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
							{ type: "text", text: "window_id=81 elements=3 snapshot_id=s00000001" },
						],
						structuredContent: {
							snapshot_id: "s00000001",
							app_name: "Scry",
							window_title: "Scry",
							window_id: 81,
							pid: 858,
							window_bounds: { x: 320, y: 36, width: 1280, height: 880 },
							screenshot_width: 320,
							screenshot_height: 220,
							screenshot_scale: 2,
							screenshot_mime_type: "image/png",
							element_count: 3,
							total_element_count: 3,
							truncated: false,
							tree_format: "elements",
							ui_tree_revision: 99,
							elements: [
								{ element_index: 0, element_token: "s00000001:0", role: "AXWindow", subrole: "AXStandardWindow", title: "Scry", frame: { x: 320, y: 36, w: 1280, h: 880 }, actions: ["AXRaise"], enabled: true },
								{ element_index: 1, parent_index: 0, depth: 1, element_token: "s00000001:1", role: "AXTextArea", value: "initial", label: "initial", frame: { x: 340, y: 80, w: 400, h: 200 }, actions: ["AXShowMenu"], enabled: true },
								{ element_index: 2, parent_index: 0, depth: 1, element_token: "s00000001:2", role: "AXButton", title: "Save", frame: { x: 760, y: 50, w: 60, h: 24 }, actions: ["AXPress"], enabled: true },
							],
						},
					},
				};
			case "set_value":
				return apiResult({ effect: "confirmed", route: "accessibility", delivery: { mode: args.delivery_mode ?? "foreground" }, committed: "committed", summary: "Set AXValue" });
			case "type_text":
				return apiResult({ effect: "confirmed", route: "accessibility", delivery: { mode: args.delivery_mode ?? "background" }, summary: "Inserted" });
			case "click":
				return apiResult({ effect: "confirmed", route: "accessibility", delivery: { mode: args.delivery_mode ?? "background" }, summary: "Clicked" });
			case "clipboard_read":
				return apiResult({ text: "previous clipboard", types: ["public.utf8-plain-text"] });
			case "clipboard_write":
				return apiResult({});
			case "bring_to_front":
				return apiResult({ focused: true });
			case "launch_app":
				return apiResult({ pid: 999, bundle_id: "com.apple.TextEdit", name: "TextEdit", launch_state: { requested: true, process_running: true, window_ready: false }, self_activation_suppressed: true, windows: [] });
			default:
				return apiResult({});
		}
	});
	const client = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: daemon.socketPath,
		spawnImpl: spawnForSocket(daemon.socketPath, undefined, daemon),
		requestTimeoutMs: 1_000,
	});
	const backend = createCuaDriverBackend(client);
	try {
		await client.start();
		const apps = await backend.listApps();
		assert.deepEqual(apps, [
			{ appName: "Scry", bundleId: "com.scry.app", pid: 858, isFrontmost: false },
			{ appName: "Finder", bundleId: "com.apple.finder", pid: 875, isFrontmost: true },
		]);

		const roots = await backend.listRoots({ pid: 858, title: "scr" });
		assert.equal(roots.length, 1);
		assert.equal(roots[0].windowId, 81);
		assert.equal(roots[0].bundleId, "com.scry.app");
		assert.equal(roots[0].rootRef, "cua-window-858-81");
		assert.deepEqual(roots[0].framePoints, { x: 320, y: 36, w: 1280, h: 880 });
		assert.equal(roots[0].isOnscreen, true);
		assert.deepEqual(calls.find((call) => call.name === "list_windows" && call.args.pid === 858)?.args, { pid: 858 });

		const frontmost = await backend.getFrontmost();
		assert.deepEqual(frontmost, { appName: "Finder", bundleId: "com.apple.finder", pid: 875, windowTitle: "Documents", windowId: 10 });

		const look = await backend.observe({ target: { pid: 858, windowId: 81 }, readText: "auto", includeImage: true });
		assert.equal(look.lookId, "s00000001");
		assert.equal(look.outline.role, "AXWindow");
		const textNode = look.parsedOutline!.nodes.find((node) => node.role === "AXTextArea");
		assert.ok(textNode);
		assert.equal(textNode!.wireRef, "s00000001:1");
		assert.equal(textNode!.value, "initial");
		assert.equal(textNode!.isTextInput, true);
		const buttonNode = look.parsedOutline!.nodes.find((node) => node.role === "AXButton");
		assert.equal(buttonNode!.canPress, true);
		assert.equal(look.image?.mimeType, "image/png");
		assert.equal(look.image?.jpegBase64, "iVBORw0KGgo=");
		assert.equal(look.image?.width, 320);
		assert.equal(look.image?.height, 220);
		assert.equal(look.window.rootRef, "cua-window-858-81");
		assert.equal(look.window.scaleFactor, 2);
		assert.deepEqual(calls.find((call) => call.name === "get_window_state")?.args, {
			pid: 858, window_id: 81, include_accessibility_tree: true, include_screenshot: true, tree_format: "elements",
		});

		const textNodeRef = look.parsedOutline!.nodes.find((node) => node.ref === "@e2")!.wireRef;
		assert.equal(textNodeRef, "s00000001:1");
		const setResult = await backend.act(actRequest({
			lookId: "s00000001",
			pid: 858,
			target: { ref: "@e2" },
			policy: "background",
			action: "setText",
			params: { text: "hello", delivery: "hid" },
		}));
		assert.equal(setResult.outcome, "worked");
		assert.equal(setResult.performed?.delivery, "ax");
		assert.equal(setResult.evidence?.cuaRoute, "accessibility");
		assert.deepEqual(calls.find((call) => call.name === "set_value")?.args, { element_token: "s00000001:1", value: "hello", pid: 858 });

		const typed = await backend.act(actRequest({
			lookId: "s00000001",
			pid: 858,
			target: { ref: "@e2" },
			policy: "background",
			action: "typeText",
			params: { text: "typed", delivery: "hid" },
		}));
		assert.equal(typed.outcome, "worked");
		assert.deepEqual(calls.find((call) => call.name === "type_text")?.args, { element_token: "s00000001:1", text: "typed", literal: true, delivery_mode: "background", pid: 858 });

		const pressed = await backend.act(actRequest({
			lookId: "s00000001",
			pid: 858,
			target: { ref: "@e3" },
			policy: "background",
			action: "press",
			params: { delivery: "hid" },
		}));
		assert.equal(pressed.outcome, "worked");
		assert.deepEqual(calls.find((call) => call.name === "click")?.args, { element_token: "s00000001:2", delivery_mode: "background", pid: 858 });

		const stale = await backend.act(actRequest({ lookId: "s00000001", target: { ref: "@e99" }, policy: "background" }));
		assert.equal(stale.outcome, "didnt");
		assert.equal(stale.error?.code, "stale_ref");

		const focus = await backend.focusWindow({ pid: 875, windowId: 10 });
		assert.equal(focus.focused, true);
		assert.deepEqual(calls.find((call) => call.name === "bring_to_front")?.args, { pid: 875, window_id: 10 });

		const launched = await backend.launchApp({ bundleId: "com.apple.TextEdit" });
		assert.deepEqual(launched, { launched: true, alreadyRunning: false, pending: true, pid: 999, activated: false });
		assert.deepEqual(calls.find((call) => call.name === "launch_app")?.args, { bundle_id: "com.apple.TextEdit" });
	} finally {
		await client.close();
		await daemon.close();
	}
});

test("backend two-tier fallback escalates through real tools and restores clipboard and frontmost", async () => {
	const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
	const daemon = await createMockDaemon((message) => {
		const name = message.name ?? "";
		const args = message.args ?? {};
		calls.push({ name, args });
		switch (name) {
			case "get_window_state":
				return {
					ok: true,
					result: {
						content: [{ type: "text", text: "ok" }],
						structuredContent: {
							snapshot_id: "s00000002",
							app_name: "Notes",
							window_title: "Note",
							window_id: 5,
							pid: 42,
							window_bounds: { x: 0, y: 0, width: 400, height: 300 },
							elements: [{ element_index: 0, element_token: "s00000002:0", role: "AXWindow", title: "Note", frame: { x: 0, y: 0, w: 400, h: 300 } }],
						},
					},
				};
			case "list_apps":
				return apiResult({ apps: [{ name: "Notes", bundle_id: "com.apple.Notes", pid: 42, running: true, active: false }, { name: "Finder", bundle_id: "com.apple.finder", pid: 875, running: true, active: true }] });
			case "list_windows":
				return apiResult({ windows: [{ app_name: "Finder", title: "Documents", pid: 875, window_id: 10, layer: 0, is_on_screen: true, z_index: 1, bounds: { x: 10, y: 20, width: 800, height: 600 } }] });
			case "clipboard_read":
				return apiResult({ text: "original clipboard", types: ["public.utf8-plain-text"] });
			case "type_text":
				if (args.delivery_mode === "background") return toolError("foreground_required", "background typing requires pointer input");
				return apiResult({ effect: "confirmed", route: "accessibility", delivery: { mode: "foreground" }, summary: "Inserted" });
			case "clipboard_write":
				return apiResult({});
			case "bring_to_front":
				return apiResult({ focused: true });
			default:
				return apiResult({});
		}
	});
	const client = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: daemon.socketPath,
		spawnImpl: spawnForSocket(daemon.socketPath, undefined, daemon),
		requestTimeoutMs: 1_000,
	});
	const backend = createCuaDriverBackend(client);
	try {
		await client.start();
		const look = await backend.observe({ target: { pid: 42, windowId: 5 }, readText: "auto", includeImage: false });
		const result = await backend.act(actRequest({
			lookId: look.lookId,
			pid: 42,
			target: { ref: "@e1" },
			policy: "default",
			action: "typeText",
			params: { text: "hi", delivery: "hid" },
		}));
		assert.equal(result.outcome, "worked");
		assert.equal((result.evidence?.twoTier as { escalatedToForeground?: boolean } | undefined)?.escalatedToForeground, true);
		const typeCalls = calls.filter((call) => call.name === "type_text");
		assert.deepEqual(typeCalls.map((call) => call.args.delivery_mode), ["background", "foreground"]);
		assert.deepEqual(calls.find((call) => call.name === "clipboard_write")?.args, { text: "original clipboard" });
		assert.deepEqual(calls.find((call) => call.name === "bring_to_front")?.args, { pid: 875, window_id: 10 });
	} finally {
		await client.close();
		await daemon.close();
	}
});

test("cua-driver platform routes methods including query APIs through an explicit cua-driver backend", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cu-cua-platform-"));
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
      if (message.name === "list_apps") structuredContent = { apps: [] };
      if (message.name === "bring_to_front") structuredContent = { focused: true };
      if (message.name === "check_permissions") structuredContent = { accessibility: true, screen_recording: true };
      if (message.name === "get_window_state") structuredContent = {
        snapshot_id: "s00000010",
        window_bounds: { x: 0, y: 0, width: 100, height: 100 },
        elements: [
          { element_index: 0, element_token: "s00000010:0", role: "AXWindow", title: "Window" },
          { element_index: 1, parent_index: 0, element_token: "s00000010:1", role: "AXTextArea", value: "" },
        ],
      };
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
		assert.deepEqual(await backend.listApps(), []);
		const focused = await backend.focusWindow({ pid: 1 }, undefined, { token: "t", resourceKey: "desktop-pid:1" });
		assert.equal(focused.focused, true);
		const ready = await backend.ensureReady({} as any, { lastPermissionCheckAt: 0 });
		assert.ok(ready.lastPermissionCheckAt > 0);
		const look = await backend.observe({ target: { pid: 1, windowId: 2 }, readText: "auto", includeImage: false });
		const text = await backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 0, limit: 10 });
		assert.equal(text.text, "");
		assert.equal(text.totalChars, 0);
		const matched = await backend.waitFor({ lookId: look.lookId, pid: 1, windowId: 2, role: "AXWindow", gone: false, timeoutMs: 100 });
		assert.equal(matched.found, true);
		await assert.rejects(
			() => backend.inspectOpenTarget!({ lookId: look.lookId, pid: 1, ref: "@e1" }),
			/stale_ref|AXOpen/,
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
