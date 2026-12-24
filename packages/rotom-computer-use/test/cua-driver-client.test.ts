import assert from "node:assert/strict";
import test from "node:test";
import {
	CUA_DRIVER_SERVE_BASE_ARGS,
	CuaDriverClient,
	CuaDriverRpcError,
	CuaDriverToolError,
	backgroundNeedsForeground,
	cuaDriverServeArgs,
	deliverWithTwoTierFallback,
	findCuaDriverBinary,
	selectMacosBackendKind,
	type CuaDriverChildLike,
	type ForegroundSnapshot,
} from "../src/platform/macos/cua-driver-backend.ts";
import type { HelperActResult, PlatformClipboardSnapshot, PlatformFrontmostResult } from "../src/platform/types.ts";
import { FakeChild, actRequest, apiResult, createMockDaemon, spawnForSocket, toolError } from "./helpers/cua-driver-mock.ts";


test("binary discovery uses override, PATH, then standard CuaDriver.app locations", async () => {
	const seen: string[] = [];
	const probe = async (candidate: string) => {
		seen.push(candidate);
		return candidate === "/opt/tools/cua-driver"
			|| candidate === "/usr/local/bin/cua-driver"
			|| candidate === "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
			|| candidate === "/Users/me/Applications/CuaDriver.app/Contents/MacOS/cua-driver";
	};
	assert.equal(await findCuaDriverBinary({ PI_COMPUTER_USE_CUA_DRIVER: "/opt/tools/cua-driver" }, probe), "/opt/tools/cua-driver");
	assert.equal(await findCuaDriverBinary({ PATH: "/usr/bin:/usr/local/bin", HOME: "/nonexistent" }, probe), "/usr/local/bin/cua-driver");
	assert.equal(await findCuaDriverBinary({ PATH: "/usr/bin", HOME: "/nonexistent" }, probe), "/Applications/CuaDriver.app/Contents/MacOS/cua-driver");
	const homeOnly = async (candidate: string) => candidate === "/Users/me/Applications/CuaDriver.app/Contents/MacOS/cua-driver";
	assert.equal(await findCuaDriverBinary({ PATH: "", HOME: "/Users/me" }, homeOnly), "/Users/me/Applications/CuaDriver.app/Contents/MacOS/cua-driver");
	const missing = async (candidate: string) => candidate === "/usr/local/bin/cua-driver";
	assert.equal(await findCuaDriverBinary({ PATH: "/usr/bin", HOME: "/Users/me" }, missing), undefined);
	assert.ok(seen.includes("/usr/local/bin/cua-driver"));
});

test("serve args default to standalone with a private socket and support embedded opt-in", () => {
	assert.deepEqual([...CUA_DRIVER_SERVE_BASE_ARGS], ["serve", "--no-overlay", "--no-permissions-gate"]);
	assert.deepEqual(cuaDriverServeArgs("/tmp/private.sock"), ["serve", "--no-overlay", "--no-permissions-gate", "--socket", "/tmp/private.sock"]);
	assert.deepEqual(cuaDriverServeArgs("/tmp/private.sock", true), ["serve", "--embedded", "--no-overlay", "--no-permissions-gate", "--socket", "/tmp/private.sock"]);
});

test("backend selector defaults to auto, throws when explicit cua-driver is missing, and honors explicit helper", async () => {
	const missing = async () => false;
	const present = async (candidate: string) => candidate.endsWith("/cua-driver");
	assert.deepEqual(await selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "helper", PATH: "/bin" }, present), {
		kind: "helper", reason: "configured_helper",
	});
	assert.deepEqual(await selectMacosBackendKind({ PATH: "/fake/bin" }, present), {
		kind: "cua-driver", binaryPath: "/fake/bin/cua-driver", reason: "auto_detected",
	}, "unset backend defaults to permission-aware auto with a present binary");
	assert.deepEqual(await selectMacosBackendKind({ PATH: "/bin" }, missing), {
		kind: "helper", reason: "auto_helper_fallback",
	}, "auto falls back to helper when the binary is absent");
	await assert.rejects(
		() => selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "cua-driver", PATH: "/bin" }, missing),
		/cua-driver executable was found|no cua-driver executable/i,
	);
	assert.deepEqual(await selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "auto", PATH: "/bin" }, missing), {
		kind: "helper", reason: "auto_helper_fallback",
	});
	assert.deepEqual(await selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "auto", PATH: "/fake/bin" }, present), {
		kind: "cua-driver", binaryPath: "/fake/bin/cua-driver", reason: "auto_detected",
	});
});

test("real Unix-socket client spawns standalone daemon, speaks method:call NDJSON, and shuts down cleanly", async () => {
	const daemon = await createMockDaemon((message) => {
		if (message.method === "call" && message.name === "list_apps") return apiResult({ apps: [{ name: "Finder", pid: 875 }] });
		return apiResult({ echo: message.name, args: message.args });
	});
	const seen: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {};
	const client = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: daemon.socketPath,
		spawnImpl: spawnForSocket(daemon.socketPath, seen, daemon),
		requestTimeoutMs: 1_000,
	});
	try {
		await client.start();
		assert.equal(client.running, true);
		assert.deepEqual([...(seen.args ?? [])], ["serve", "--no-overlay", "--no-permissions-gate", "--socket", daemon.socketPath]);
		assert.equal(seen.env?.CUA_DRIVER_EMBEDDED, undefined);

		const apps = await client.request<{ apps: Array<{ name: string; pid: number }> }>("list_apps");
		assert.deepEqual(apps.apps, [{ name: "Finder", pid: 875 }]);
		assert.deepEqual(daemon.received[0], { method: "call", name: "list_apps", args: {} });

		const echo = await client.request<{ echo: string; args: Record<string, unknown> }>("get_window_state", { pid: 858, window_id: 81, tree_format: "elements" });
		assert.equal(echo.echo, "get_window_state");
		assert.deepEqual(echo.args, { pid: 858, window_id: 81, tree_format: "elements" });
		assert.deepEqual(daemon.received[1], { method: "call", name: "get_window_state", args: { pid: 858, window_id: 81, tree_format: "elements" } });
	} finally {
		await client.close();
		await daemon.close();
	}
	assert.equal(client.running, false);
	assert.equal(daemon.received.some((message) => message.method === "shutdown"), true);
	await assert.rejects(() => client.request("list_apps"), /not running|closed/);
});

test("embedded opt-in passes --embedded and CUA_DRIVER_EMBEDDED=1", async () => {
	const daemon = await createMockDaemon(() => apiResult({}));
	const seen: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {};
	const client = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: daemon.socketPath,
		embedded: true,
		spawnImpl: spawnForSocket(daemon.socketPath, seen, daemon),
		requestTimeoutMs: 1_000,
	});
	try {
		await client.start();
		assert.deepEqual([...(seen.args ?? [])], ["serve", "--embedded", "--no-overlay", "--no-permissions-gate", "--socket", daemon.socketPath]);
		assert.equal(seen.env?.CUA_DRIVER_EMBEDDED, "1");
	} finally {
		await client.close();
		await daemon.close();
	}
});

test("client surfaces envelope errors, tool errors with codes, timeout, abort, and fatal exit", async () => {
	const mode = { value: "envelope" };
	const daemon = await createMockDaemon((message) => {
		switch (mode.value) {
			case "envelope": return { ok: false, error: "boom", exit_code: 2 };
			case "tool": return toolError("foreground_required", "background dropped");
			case "hung": return undefined;
			default: return apiResult({});
		}
	});
	const client = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: daemon.socketPath,
		spawnImpl: spawnForSocket(daemon.socketPath, undefined, daemon),
		requestTimeoutMs: 500,
	});
	try {
		await client.start();
		await assert.rejects(() => client.request("list_apps"), (error: any) => error instanceof CuaDriverRpcError && error.code === "exit_2" && /boom/.test(error.message));
		mode.value = "tool";
		await assert.rejects(() => client.request("set_value"), (error: any) => error instanceof CuaDriverToolError && error.code === "foreground_required" && /dropped/.test(error.message));
		mode.value = "hung";
		await assert.rejects(() => client.request("list_apps", {}, { timeoutMs: 20 }), /timed out after 20ms/);
		const controller = new AbortController();
		const aborted = client.request("list_apps", {}, { signal: controller.signal, timeoutMs: 1_000 });
		controller.abort();
		await assert.rejects(() => aborted, /aborted/i);
	} finally {
		await client.close();
		await daemon.close();
	}

	let fatalCalls = 0;
	const startup = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: "/tmp/unused-cua-test.sock",
		spawnImpl: () => {
			const child = new FakeChild();
			queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
			return child as unknown as CuaDriverChildLike;
		},
		startTimeoutMs: 200,
		onFatal: () => { fatalCalls += 1; },
	});
	await assert.rejects(() => startup.start(), /spawn ENOENT/);
	assert.equal(startup.running, false);
	assert.ok(fatalCalls >= 1);

	const liveDaemon = await createMockDaemon(() => apiResult({}));
	let child!: FakeChild;
	const live = new CuaDriverClient({
		binaryPath: "/fake/cua-driver",
		socketPath: liveDaemon.socketPath,
		spawnImpl: () => {
			child = new FakeChild();
			void liveDaemon.listen().then(() => child.stderr.write(`CuaDriver daemon listening on ${liveDaemon.socketPath}\n`));
			return child as unknown as CuaDriverChildLike;
		},
		onFatal: () => { fatalCalls += 1; },
	});
	await live.start();
	child.emit("exit", 1, null);
	assert.ok(fatalCalls >= 2);
	await live.close();
	await liveDaemon.close();
});

test("two-tier delivery escalates only on explicit background-ineffective signals and restores state", async () => {
	const calls: Array<Record<string, unknown>> = [];
	let snapshotCalls = 0;
	let restoreCalls = 0;
	const snapshot: ForegroundSnapshot = {
		frontmost: { appName: "Notes", pid: 42 } satisfies PlatformFrontmostResult,
		clipboard: { changeCount: 1, totalBytes: 3, items: [] } satisfies PlatformClipboardSnapshot,
	};
	const result = await deliverWithTwoTierFallback(actRequest(), {
		act: async (request) => {
			const params = request.params as Record<string, unknown>;
			calls.push(params);
			if (params.delivery_mode === "background") {
				return { outcome: "didnt", error: { code: "foreground_required", message: "non-AX window dropped background click" } } satisfies HelperActResult;
			}
			return { outcome: "worked", performed: { delivery: "hid" } } satisfies HelperActResult;
		},
		snapshot: async () => { snapshotCalls += 1; return snapshot; },
		restore: async (value) => { restoreCalls += 1; assert.deepEqual(value, snapshot); },
	});
	assert.equal(snapshotCalls, 1);
	assert.equal(restoreCalls, 1);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].delivery_mode, "background");
	assert.equal(calls[1].delivery_mode, "foreground");
	assert.equal(result.escalatedToForeground, true);
	assert.equal(result.restored, true);
	assert.equal(result.result.outcome, "worked");
	assert.deepEqual(result.result.evidence?.twoTier, { backgroundAttempt: "didnt", escalatedToForeground: true });
});

test("two-tier delivery does not move focus on a normal success or under non-default policy", async () => {
	let snapshotCalls = 0;
	const calls: string[] = [];
	const success = await deliverWithTwoTierFallback(actRequest(), {
		act: async (request) => {
			calls.push(String((request.params as Record<string, unknown>).delivery_mode));
			return { outcome: "worked" };
		},
		snapshot: async () => { snapshotCalls += 1; return {}; },
		restore: async () => undefined,
	});
	assert.equal(success.escalatedToForeground, false);
	assert.deepEqual(calls, ["background"]);
	assert.equal(snapshotCalls, 0);

	for (const policy of ["ax_only", "background", "background_text"] as const) {
		const policyCalls: string[] = [];
		const result = await deliverWithTwoTierFallback(actRequest({ policy }), {
			act: async (request) => {
				policyCalls.push(String((request.params as Record<string, unknown>).delivery_mode));
				return { outcome: "didnt", error: { code: "foreground_required", message: "background failed" } };
			},
			snapshot: async () => ({ frontmost: { appName: "Notes", pid: 7 } }),
			restore: async () => undefined,
		});
		assert.equal(result.escalatedToForeground, false, policy);
		assert.deepEqual(policyCalls, ["background"], policy);
	}
});

test("restore failure is reported without masking the foreground action", async () => {
	const result = await deliverWithTwoTierFallback(actRequest(), {
		act: async (request) => {
			const mode = (request.params as Record<string, unknown>).delivery_mode;
			return mode === "background"
				? { outcome: "didnt", error: { code: "foreground_required" } }
				: { outcome: "worked" };
		},
		snapshot: async () => ({ frontmost: { appName: "Notes", pid: 7 } }),
		restore: async () => { throw new Error("clipboard restore failed"); },
	});
	assert.equal(result.escalatedToForeground, true);
	assert.equal(result.restored, false);
	assert.match(result.restoreError ?? "", /clipboard restore failed/);
});

test("backgroundNeedsForeground ignores ordinary action failures and ambiguous results", () => {
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", error: { code: "stale_ref", message: "node is gone" } }, undefined), false);
	assert.equal(backgroundNeedsForeground({ outcome: "worked" }, undefined), false);
	assert.equal(backgroundNeedsForeground(undefined, Object.assign(new Error("foreground required"), { code: "foreground_required" })), true);
	assert.equal(backgroundNeedsForeground(undefined, Object.assign(new Error("dropped"), { code: "background_dropped" })), true);
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", evidence: { backgroundDelivery: "dropped" } }, undefined), true);
	// Finding 8: an ambiguous post or a message alone must never trigger a replay.
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", error: { code: "background_ineffective" } }, undefined), false);
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", evidence: { backgroundIneffective: true } }, undefined), false);
	assert.equal(backgroundNeedsForeground(undefined, new Error("event not delivered")), false);
});
