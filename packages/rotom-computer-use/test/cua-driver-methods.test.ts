import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { CuaDriverClient, createCuaDriverBackend, inspectOpenTargetUrl } from "../src/platform/macos/cua-driver-backend.ts";
import { apiResult, createMockDaemon, spawnForSocket, toolError } from "./helpers/cua-driver-mock.ts";

function elementsFixture(value = "hello world") {
	return [
		{ element_index: 0, element_token: "s00000002:0", role: "AXWindow", title: "Doc" },
		{ element_index: 1, parent_index: 0, element_token: "s00000002:1", role: "AXTextArea", value },
		{ element_index: 2, parent_index: 0, element_token: "s00000002:2", role: "AXTextField", subrole: "AXSecureTextField", value: "secret" },
		{ element_index: 3, parent_index: 0, element_token: "s00000002:3", role: "AXButton", title: "Save" },
	];
}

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

test("readText slices bounded UTF-16-safe text from fresh elements and redacts secure fields", async () => {
	let value = "hello 🌍 world";
	const ctx = await startBackend((message) => {
		if (message.name === "get_window_state") {
			return apiResult({
				snapshot_id: "s00000002",
				window_id: 5,
				pid: 42,
				window_bounds: { x: 0, y: 0, width: 300, height: 200 },
				elements: elementsFixture(value),
			});
		}
		return apiResult({});
	});
	try {
		const look = await ctx.backend.observe({ target: { pid: 42, windowId: 5 }, readText: "auto", includeImage: false });
		assert.equal(look.lookId, "s00000002");
		const first = await ctx.backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 0, limit: 5 });
		assert.deepEqual(first, { text: "hello", offset: 0, limit: 5, totalChars: 13, hasMore: true });
		const slice = await ctx.backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 6, limit: 1 });
		assert.deepEqual(slice, { text: "🌍", offset: 6, limit: 1, totalChars: 13, hasMore: true });
		const tail = await ctx.backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 8, limit: 50 });
		assert.deepEqual(tail, { text: "world", offset: 8, limit: 50, totalChars: 13, hasMore: false });
		const past = await ctx.backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 99, limit: 10 });
		assert.deepEqual(past, { text: "", offset: 99, limit: 10, totalChars: 13, hasMore: false });
		value = "updated text";
		const updated = await ctx.backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 0, limit: 100 });
		assert.equal(updated.text, "updated text");
		await assert.rejects(
			() => ctx.backend.readText({ lookId: look.lookId, elementRef: "@e3", offset: 0, limit: 10 }),
			(error: any) => error.code === "secure_text_unreadable",
		);
		await assert.rejects(
			() => ctx.backend.readText({ lookId: look.lookId, elementRef: "@e4", offset: 0, limit: 10 }),
			(error: any) => error.code === "text_unavailable",
		);
		await assert.rejects(
			() => ctx.backend.readText({ lookId: "missing", elementRef: "@e2", offset: 0, limit: 10 }),
			(error: any) => error.code === "stale_look",
		);
		await assert.rejects(
			() => ctx.backend.readText({ lookId: look.lookId, elementRef: "@e99", offset: 0, limit: 10 }),
			(error: any) => error.code === "element_ref_invalid",
		);
	} finally {
		await ctx.close();
	}
});

test("waitFor matches, times out, handles absence, scope and abort", async () => {
	let present = true;
	let windowAlive = true;
	let value = "hello world";
	const ctx = await startBackend((message) => {
		if (message.name === "get_window_state") {
			if (!windowAlive) return toolError("window_not_found", "window is gone");
			return apiResult({
				snapshot_id: "s00000002",
				window_id: 5,
				pid: 42,
				window_bounds: { x: 0, y: 0, width: 300, height: 200 },
				elements: present ? elementsFixture(value) : elementsFixture("other").filter((element) => element.role !== "AXTextArea"),
			});
		}
		if (message.name === "list_windows") {
			return apiResult({ windows: windowAlive ? [{ window_id: 5, pid: 42, title: "Doc" }] : [] });
		}
		return apiResult({});
	});
	try {
		const look = await ctx.backend.observe({ target: { pid: 42, windowId: 5 }, readText: "auto", includeImage: false });
		const matched = await ctx.backend.waitFor({ lookId: look.lookId, pid: 42, windowId: 5, role: "AXTextArea", text: "HELLO", gone: false, timeoutMs: 200 });
		assert.deepEqual(matched, { found: true, nodeCount: 4 });
		const valueMatched = await ctx.backend.waitFor({ lookId: look.lookId, pid: 42, windowId: 5, value: "hello world", gone: false, timeoutMs: 200 });
		assert.equal(valueMatched.found, true);
		const scoped = await ctx.backend.waitFor({ lookId: look.lookId, pid: 42, windowId: 5, scopeRef: "@e2", text: "world", gone: false, timeoutMs: 200 });
		assert.equal(scoped.found, true);
		const scopedMiss = await ctx.backend.waitFor({ lookId: look.lookId, pid: 42, windowId: 5, scopeRef: "@e2", text: "Save", gone: false, timeoutMs: 120 });
		assert.equal(scopedMiss.found, false);
		assert.equal(scopedMiss.timedOut, true);
		await assert.rejects(
			() => ctx.backend.waitFor({ lookId: look.lookId, pid: 42, windowId: 5, scopeRef: "@e99", text: "x", gone: false, timeoutMs: 120 }),
			(error: any) => error.code === "element_ref_invalid",
		);
		await assert.rejects(
			() => ctx.backend.waitFor({ pid: 42, windowId: 5, gone: false, timeoutMs: 120 }),
			(error: any) => error.code === "invalid_args",
		);

		const timedOut = await ctx.backend.waitFor({ pid: 42, windowId: 5, text: "never-there", gone: false, timeoutMs: 120 });
		assert.equal(timedOut.found, false);
		assert.equal(timedOut.timedOut, true);
		assert.equal(timedOut.nodeCount, 4);

		const goneNow = await ctx.backend.waitFor({ pid: 42, windowId: 5, text: "never-there", gone: true, timeoutMs: 200 });
		assert.deepEqual(goneNow, { found: true, gone: true, nodeCount: 4 });

		const pendingGone = ctx.backend.waitFor({ pid: 42, windowId: 5, text: "hello", gone: true, timeoutMs: 2_000 });
		setTimeout(() => { present = false; }, 80);
		const goneLater = await pendingGone;
		assert.equal(goneLater.found, true);
		assert.equal(goneLater.gone, true);

		present = true;
		const controller = new AbortController();
		const aborted = ctx.backend.waitFor({ pid: 42, windowId: 5, text: "never-there", gone: false, timeoutMs: 5_000 }, { signal: controller.signal });
		setTimeout(() => controller.abort(), 60);
		await assert.rejects(() => aborted, /aborted/i);

		windowAlive = false;
		const goneWindow = await ctx.backend.waitFor({ pid: 42, windowId: 5, text: "hello", gone: true, timeoutMs: 500 });
		assert.deepEqual(goneWindow, { found: true, gone: true, nodeCount: 0 });
		const missingWindow = await ctx.backend.waitFor({ pid: 42, windowId: 5, text: "hello", gone: false, timeoutMs: 500 });
		assert.equal(missingWindow.found, false);
		assert.equal((missingWindow as any).reason, "window_not_found");
	} finally {
		await ctx.close();
	}
});

test("inspectOpenTargetUrl reports file, directory, package, unknown and resolves symlinks safely", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cu-open-target-"));
	try {
		const file = join(dir, "sample.txt");
		const folder = join(dir, "folder");
		const packageDir = join(dir, "Demo.app");
		const linkFile = join(dir, "alias.txt");
		const linkDir = join(dir, "alias-dir");
		writeFileSync(file, "hello");
		mkdirSync(folder);
		mkdirSync(packageDir);
		symlinkSync(file, linkFile);
		symlinkSync(folder, linkDir);
		const fileUrl = pathToFileURL(file).href;
		const resolvedFileUrl = pathToFileURL(realpathSync(file)).href;
		const expectedFileDigest = createHash("sha256").update(`${fileUrl}\n${resolvedFileUrl}\nfile`).digest("hex");
		const inspectedFile = await inspectOpenTargetUrl(fileUrl);
		assert.deepEqual(inspectedFile, { kind: "file", fingerprint: expectedFileDigest });
		assert.deepEqual(await inspectOpenTargetUrl(pathToFileURL(folder).href).then((target) => target.kind), "directory");
		assert.deepEqual(await inspectOpenTargetUrl(pathToFileURL(packageDir).href).then((target) => target.kind), "package");
		assert.deepEqual(await inspectOpenTargetUrl(pathToFileURL(linkFile).href).then((target) => target.kind), "file");
		assert.deepEqual(await inspectOpenTargetUrl(pathToFileURL(linkDir).href).then((target) => target.kind), "directory");
		assert.deepEqual(await inspectOpenTargetUrl(pathToFileURL(join(dir, "missing.txt")).href).then((target) => target.kind), "unknown");
		assert.deepEqual(await inspectOpenTargetUrl("https://example.com/a").then((target) => target.kind), "unknown");
		assert.deepEqual(await inspectOpenTargetUrl("file://remote-host/tmp/x").then((target) => target.kind), "unknown");
		assert.deepEqual(await inspectOpenTargetUrl(undefined).then((target) => target.kind), "unknown");
		assert.match(expectedFileDigest, /^[0-9a-f]{64}$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("inspectOpenTarget reads a live element URL and rejects non-open or wrong-app refs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cu-open-target-backend-"));
	const file = join(dir, "target.txt");
	writeFileSync(file, "x");
	const fileUrl = pathToFileURL(file).href;
	let url = fileUrl;
	let actions = ["AXOpen"];
	const ctx = await startBackend((message) => {
		if (message.name === "get_window_state") {
			return apiResult({
				snapshot_id: "s00000002",
				window_id: 5,
				pid: 42,
				window_bounds: { x: 0, y: 0, width: 300, height: 200 },
				elements: [
					{ element_index: 0, element_token: "s00000002:0", role: "AXWindow", title: "Doc" },
					{ element_index: 1, parent_index: 0, element_token: "s00000002:1", role: "AXRow", title: "target.txt", actions, url },
				],
			});
		}
		return apiResult({});
	});
	try {
		const look = await ctx.backend.observe({ target: { pid: 42, windowId: 5 }, readText: "auto", includeImage: false });
		const target = await ctx.backend.inspectOpenTarget({ lookId: look.lookId, pid: 42, ref: "@e2" });
		assert.equal(target.kind, "file");
		assert.match(target.fingerprint, /^[0-9a-f]{64}$/);
		actions = ["AXShowMenu"];
		url = "";
		await assert.rejects(
			() => ctx.backend.inspectOpenTarget({ lookId: look.lookId, pid: 42, ref: "@e2" }),
			(error: any) => error.code === "stale_ref",
		);
		actions = ["AXOpen"];
		url = fileUrl;
		await assert.rejects(
			() => ctx.backend.inspectOpenTarget({ lookId: look.lookId, pid: 7, ref: "@e2" }),
			(error: any) => error.code === "stale_ref",
		);
		await assert.rejects(
			() => ctx.backend.inspectOpenTarget({ lookId: "missing", pid: 42, ref: "@e2" }),
			(error: any) => error.code === "stale_look",
		);
	} finally {
		await ctx.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readText and waitFor refresh the look wire tokens so later actions do not hit stale_element_token", async () => {
	let reads = 0;
	const values = ["first", "second", "third"];
	const actions: Array<{ name: string; args: Record<string, unknown> }> = [];
	const ctx = await startBackend((message) => {
		const name = message.name ?? "";
		const args = message.args ?? {};
		if (name === "get_window_state") {
			const current = Math.min(reads, values.length - 1);
			const id = `s${String(current + 1).padStart(8, "0")}`;
			reads += 1;
			return apiResult({
				snapshot_id: id,
				window_id: 5,
				pid: 42,
				window_bounds: { x: 0, y: 0, width: 300, height: 200 },
				elements: [
					{ element_index: 0, element_token: `${id}:0`, role: "AXWindow", title: "Doc" },
					{ element_index: 1, parent_index: 0, element_token: `${id}:1`, role: "AXTextArea", value: values[current] },
				],
			});
		}
		if (name === "click" || name === "type_text") {
			actions.push({ name, args });
			return apiResult({ effect: "confirmed", route: "accessibility", delivery: { mode: args.delivery_mode ?? "background" }, summary: "ok" });
		}
		return apiResult({});
	});
	try {
		const look = await ctx.backend.observe({ target: { pid: 42, windowId: 5 }, readText: "auto", includeImage: false });
		assert.equal(look.lookId, "s00000001");
		const read = await ctx.backend.readText({ lookId: look.lookId, elementRef: "@e2", offset: 0, limit: 20 });
		assert.equal(read.text, "second");
		const clicked = await ctx.backend.act({
			lookId: look.lookId,
			pid: 42,
			target: { ref: "@e2" },
			policy: "background",
			action: "click",
			params: { delivery: "hid" },
		});
		assert.equal(clicked.outcome, "worked");
		assert.equal(actions.find((entry) => entry.name === "click")?.args.element_token, "s00000002:1");
		const matched = await ctx.backend.waitFor({ lookId: look.lookId, pid: 42, windowId: 5, role: "AXTextArea", text: "third", gone: false, timeoutMs: 200 });
		assert.equal(matched.found, true);
		const typed = await ctx.backend.act({
			lookId: look.lookId,
			pid: 42,
			target: { ref: "@e2" },
			policy: "background",
			action: "typeText",
			params: { text: "fresh", delivery: "hid" },
		});
		assert.equal(typed.outcome, "worked");
		assert.equal(actions.find((entry) => entry.name === "type_text")?.args.element_token, "s00000003:1");
	} finally {
		await ctx.close();
	}
});
