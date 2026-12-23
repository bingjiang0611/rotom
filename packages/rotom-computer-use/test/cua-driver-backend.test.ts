import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
	CUA_DRIVER_SERVE_ARGS,
	CuaDriverEmbeddedClient,
	backgroundNeedsForeground,
	deliverWithTwoTierFallback,
	findCuaDriverBinary,
	selectMacosBackendKind,
	type CuaDriverChildLike,
	type ForegroundSnapshot,
} from "../src/platform/macos/cua-driver-backend.ts";
import type { HelperActResult, PlatformActRequest, PlatformClipboardSnapshot, PlatformFrontmostResult } from "../src/platform/types.ts";

class FakeChild extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly writes: string[] = [];
	killed = false;
	readonly stdin: Writable;
	private readonly onWrite?: (line: string) => void;
	constructor(onWrite?: (line: string) => void) {
		super();
		this.onWrite = onWrite;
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
		policy: "background",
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

test("backend selector keeps helper by default and falls back in auto mode when cua-driver is absent", async () => {
	const missing = async () => false;
	const present = async (candidate: string) => candidate.endsWith("/cua-driver");
	assert.deepEqual(await selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "helper", PATH: "/bin" }, present), {
		kind: "helper", reason: "configured_helper",
	});
	assert.deepEqual(await selectMacosBackendKind({ PI_COMPUTER_USE_BACKEND: "cua-driver", PATH: "/bin" }, missing), {
		kind: "helper", reason: "cua_driver_missing",
	});
	assert.deepEqual(await selectMacosBackendKind({ PATH: "/bin" }, missing), {
		kind: "helper", reason: "auto_helper_fallback",
	});
	assert.deepEqual(await selectMacosBackendKind({ PATH: "/fake/bin" }, present), {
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
	const result = await deliverWithTwoTierFallback(actRequest({ policy: "ax_only" }), {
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

test("backgroundNeedsForeground ignores ordinary action failures", () => {
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", error: { code: "stale_ref", message: "node is gone" } }, undefined), false);
	assert.equal(backgroundNeedsForeground({ outcome: "worked" }, undefined), false);
	assert.equal(backgroundNeedsForeground(undefined, Object.assign(new Error("foreground required"), { code: "foreground_required" })), true);
	assert.equal(backgroundNeedsForeground({ outcome: "didnt", evidence: { backgroundDelivery: "dropped" } }, undefined), true);
});
