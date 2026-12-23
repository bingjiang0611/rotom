import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
	CUA_DRIVER_SERVE_ARGS,
	CuaDriverEmbeddedClient,
	backgroundNeedsForeground,
	createCuaDriverBackend,
	deliverWithTwoTierFallback,
	findCuaDriverBinary,
	selectMacosBackendKind,
	type CuaDriverChildLike,
	type ForegroundSnapshot,
} from "../src/platform/macos/cua-driver-backend.ts";
import type { HelperActResult, PlatformActRequest, PlatformClipboardSnapshot, PlatformFrontmostResult } from "../src/platform/types.ts";
import { platformBackendForRuntime } from "../src/platform/index.ts";

class FakeChild extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly writes: string[] = [];
	killed = false;
	readonly stdin: Writable;
	private readonly onWrite?: (line: string) => void;
	constructor(onWrite?: (line: string) => void, emitSpawn = true) {
		super();
		this.onWrite = onWrite;
		if (emitSpawn) queueMicrotask(() => this.emit("spawn"));
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				const text = String(chunk);
				this.writes.push(text);
				this.onWrite?.(text);
				callback();
			},
		});
	}
	kill(): boolean {
		this.killed = true;
		this.emit("exit", 0, null);
		return true;
	}
}

function actRequest(overrides: Partial<PlatformActRequest> = {}): PlatformActRequest {
	return {
		lookId: "look-1",
		target: { ref: "@r1" },
		policy: "default",
		action: "click",
		params: { delivery: "hid" },
		...overrides,
	} as PlatformActRequest;
}

test("binary discovery uses the explicit override, then PATH; absence is reported cleanly", async () => {
	const seen: string[] = [];
	const probe = async (candidate: string) => {
		seen.push(candidate);
		return candidate === "/opt/tools/cua-driver" || candidate === "/usr/local/bin/cua-driver";
	};
	assert.equal(await findCuaDriverBinary({ PI_COMPUTER_USE_CUA_DRIVER: "/opt/tools/cua-driver" }, probe), "/opt/tools/cua-driver");
	assert.equal(await findCuaDriverBinary({ PATH: "/usr/bin:/usr/local/bin" }, probe), "/usr/local/bin/cua-driver");
	assert.equal(await findCuaDriverBinary({ PATH: "/usr/bin" }, probe), undefined);
	assert.ok(seen.includes("/usr/local/bin/cua-driver"));
});

test("backend selector defaults to helper, throws when explicit cua-driver is missing, and supports opt-in auto", async () => {
	const missing = async () => false;
	const present = async (candidate: string) => candidate.endsWith("/cua-driver");
	assert.deepEqual(await selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "helper", PATH: "/bin" }, present), {
		kind: "helper", reason: "configured_helper",
	});
	assert.deepEqual(await selectMacosBackendKind({ PATH: "/bin" }, present), {
		kind: "helper", reason: "configured_helper",
	}, "cua-driver is opt-in, not auto-detected by default");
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

test("embedded RPC client spawns serve with the safe flags, frames JSON lines, and closes cleanly", async () => {
	let child!: FakeChild;
	const spawnImpl = (command: string, args: readonly string[]) => {
		assert.equal(command, "/fake/cua-driver");
		assert.deepEqual([...args], [...CUA_DRIVER_SERVE_ARGS]);
		child = new FakeChild((line) => {
			const request = JSON.parse(line);
			child.stdout.write(`${JSON.stringify({ id: request.id, result: { echo: request.method } })}\n`);
		});
		return child as unknown as CuaDriverChildLike;
	};
	const client = new CuaDriverEmbeddedClient({ binaryPath: "/fake/cua-driver", spawnImpl, requestTimeoutMs: 500 });
	await client.start();
	assert.equal(client.running, true);
	assert.deepEqual(await client.request("listApps"), { echo: "listApps" });
	assert.deepEqual(await client.request("look", { windowId: 7 }), { echo: "look" });
	assert.equal(child.writes.length, 2);
	await client.close();
	assert.equal(child.killed, true);
	assert.equal(client.running, false);
	await assert.rejects(() => client.request("listApps"), /not running|closed/);
});

test("embedded RPC client surfaces server errors with their code", async () => {
	const spawnImpl = () => {
		const child = new FakeChild((line) => {
			const request = JSON.parse(line);
			child.stdout.write(`${JSON.stringify({ id: request.id, error: { code: "foreground_required", message: "window is occluded" } })}\n`);
		});
		return child as unknown as CuaDriverChildLike;
	};
	const client = new CuaDriverEmbeddedClient({ binaryPath: "/fake/cua-driver", spawnImpl, requestTimeoutMs: 500 });
	await client.start();
	await assert.rejects(() => client.request("act"), (error: any) => error.code === "foreground_required" && /occluded/.test(error.message));
	await client.close();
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

test("two-tier delivery does not move focus on a normal success or under foreground policy", async () => {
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

	const foregroundCalls: string[] = [];
	const direct = await deliverWithTwoTierFallback(actRequest({ policy: "foreground" }), {
		act: async (request) => {
			foregroundCalls.push(String((request.params as Record<string, unknown>).delivery_mode));
			return { outcome: "worked" };
		},
		snapshot: async () => { snapshotCalls += 1; return {}; },
		restore: async () => undefined,
	});
	assert.equal(direct.escalatedToForeground, false);
	assert.deepEqual(foregroundCalls, ["background"]);
});

test("restore failure is reported without masking the foreground action", async () => {
	const result = await deliverWithTwoTierFallback(actRequest(), {
		act: async (request) => {
			const mode = (request.params as Record<string, unknown>).delivery_mode;
			return mode === "background"
				? { outcome: "didnt", error: { code: "background_ineffective" } }
				: { outcome: "worked" };
		},
		snapshot: async () => ({ frontmost: { appName: "Notes", pid: 7 } }),
		restore: async () => { throw new Error("clipboard restore failed"); },
	});
	assert.equal(result.escalatedToForeground, true);
	assert.equal(result.restored, false);
	assert.match(result.restoreError ?? "", /clipboard restore failed/);
});

test("two-tier never escalates for ax_only, background, or background_text policy", async () => {
	for (const policy of ["ax_only", "background", "background_text"] as const) {
		const calls: string[] = [];
		const result = await deliverWithTwoTierFallback(actRequest({ policy }), {
			act: async (request) => {
				calls.push(String((request.params as Record<string, unknown>).delivery_mode));
				return { outcome: "didnt", error: { code: "foreground_required", message: "background failed" } };
			},
			snapshot: async () => ({ frontmost: { appName: "Notes", pid: 7 } }),
			restore: async () => undefined,
		});
		assert.equal(result.escalatedToForeground, false, policy);
		assert.deepEqual(calls, ["background"], policy);
	}
});

test("backgroundNeedsForeground ignores ordinary action failures", () => {
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", error: { code: "stale_ref", message: "node is gone" } }, undefined), false);
	assert.equal(backgroundNeedsForeground({ outcome: "worked" }, undefined), false);
	assert.equal(backgroundNeedsForeground(undefined, Object.assign(new Error("foreground required"), { code: "foreground_required" })), true);
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", evidence: { backgroundDelivery: "dropped" } }, undefined), true);
});

test("embedded client rejects startup errors, honors abort and timeout, and reports fatal exit", async () => {
	let fatalCalls = 0;
	let child!: FakeChild;
	const client = new CuaDriverEmbeddedClient({
		binaryPath: "/fake/cua-driver",
		spawnImpl: () => {
			child = new FakeChild(undefined, false);
			queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
			return child as unknown as CuaDriverChildLike;
		},
		requestTimeoutMs: 500,
		onFatal: () => { fatalCalls += 1; },
	});
	await assert.rejects(() => client.start(), /spawn ENOENT/);
	assert.equal(client.running, false);
	assert.ok(fatalCalls >= 1);

	let live!: FakeChild;
	const liveClient = new CuaDriverEmbeddedClient({
		binaryPath: "/fake/cua-driver",
		spawnImpl: () => {
			live = new FakeChild();
			return live as unknown as CuaDriverChildLike;
		},
		requestTimeoutMs: 500,
	});
	await liveClient.start();
	const controller = new AbortController();
	const aborted = liveClient.request("listApps", {}, { signal: controller.signal });
	controller.abort();
	await assert.rejects(() => aborted, /aborted/i);
	await assert.rejects(() => liveClient.request("listApps", {}, { timeoutMs: 15 }), /timed out after 15ms/);
	await liveClient.close();
});

test("cua-driver backend propagates params delivery_mode, guards clipboard changeCount, and restores frontmost independently", async () => {
	const acts: Array<{ params: Record<string, unknown>; delivery_mode?: string }> = [];
	const restores: Array<Record<string, unknown>> = [];
	const spawnImpl = () => {
		const child = new FakeChild((line) => {
			const request = JSON.parse(line);
			if (request.method === "act") {
				acts.push(request);
				if (request.params?.delivery_mode === "background") {
					child.stdout.write(`${JSON.stringify({ id: request.id, result: { outcome: "didnt", error: { code: "foreground_required", message: "dropped" } } })}\n`);
				} else {
					child.stdout.write(`${JSON.stringify({ id: request.id, result: { outcome: "worked", performed: { delivery: "hid" } } })}\n`);
				}
			} else if (request.method === "getFrontmost") {
				child.stdout.write(`${JSON.stringify({ id: request.id, result: { appName: "Notes", pid: 42 } })}\n`);
			} else if (request.method === "clipboardSnapshot") {
				child.stdout.write(`${JSON.stringify({ id: request.id, result: { changeCount: 7, totalBytes: 0, items: [] } })}\n`);
			} else if (request.method === "clipboardRestore") {
				restores.push(request.params);
				child.stdout.write(`${JSON.stringify({ id: request.id, error: { code: "clipboard_changed", message: "user changed clipboard" } })}\n`);
			} else if (request.method === "restoreFrontmost") {
				restores.push(request.params);
				child.stdout.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
			}
		});
		return child as unknown as CuaDriverChildLike;
	};
	const client = new CuaDriverEmbeddedClient({ binaryPath: "/fake/cua-driver", spawnImpl, requestTimeoutMs: 500 });
	await client.start();
	const backend = createCuaDriverBackend(client);
	const result = await backend.act(actRequest(), { timeoutMs: 100 });
	assert.equal(result.outcome, "worked");
	assert.deepEqual(acts.map((request) => request.params.delivery_mode), ["background", "foreground"]);
	assert.equal(restores[0].changeCount, 7);
	assert.ok(restores.some((value) => value.pid === 42), "restoreFrontmost must run even when clipboardRestore failed");
	await client.close();
});

test("cua-driver platform routes unsupported helper-only methods clearly instead of split-brain", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "cu-cua-platform-"));
	const script = join(dir, "cua-driver");
	writeFileSync(script, `#!/usr/bin/env node
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    const request = JSON.parse(line);
    if (request.method === "listApps") process.stdout.write(JSON.stringify({ id: request.id, result: { apps: [] } }) + "\\n");
  }
});
`);
	chmodSync(script, 0o700);
	const previousBackend = process.env.PI_COMPUTER_USE_BACKEND;
	const previousBinary = process.env.PI_COMPUTER_USE_CUA_DRIVER;
	process.env.PI_COMPUTER_USE_BACKEND = "cua-driver";
	process.env.PI_COMPUTER_USE_CUA_DRIVER = script;
	const backend = platformBackendForRuntime("darwin");
	try {
		assert.deepEqual(await backend.listApps(), []);
		await assert.rejects(() => backend.readText({ lookId: "l", elementRef: "@e1", offset: 0, limit: 10 }), /does not implement 'readText'/);
		await assert.rejects(() => backend.waitFor({ gone: false, timeoutMs: 10 }), /does not implement 'waitFor'/);
		await assert.rejects(() => backend.focusWindow({ pid: 1 }, undefined, { token: "t", resourceKey: "desktop-pid:1" }), /does not implement 'focusWindow'/);
		await assert.rejects(() => backend.inspectOpenTarget!({ lookId: "l", pid: 1, ref: "@e1" }), /does not implement 'inspectOpenTarget'/);
	} finally {
		await backend.shutdown?.();
		if (previousBackend === undefined) delete process.env.PI_COMPUTER_USE_BACKEND;
		else process.env.PI_COMPUTER_USE_BACKEND = previousBackend;
		if (previousBinary === undefined) delete process.env.PI_COMPUTER_USE_CUA_DRIVER;
		else process.env.PI_COMPUTER_USE_CUA_DRIVER = previousBinary;
		rmSync(dir, { recursive: true, force: true });
	}
});
