import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createHelperClient,
	guideSteps,
	helperLocations,
	helperRequest,
	helperUnreachableError,
	permissionSummary,
	preparePermissions,
	readPermissions,
} from "./helper-permissions.mjs";

const GRANTED = { accessibility: true, screenRecording: true };
const MISSING_BOTH = { accessibility: false, screenRecording: false };

/** Records every side effect so tests assert the sequence, not just the outcome. */
function fakeClient({ statuses, failRestart = false, registerFails = false, launchFails = false, paneFails = false, bundleId = "com.injacency.fixture", guide } = {}) {
	const calls = [];
	const queue = [...statuses];
	let current = statuses[0];
	// `guide` is the helper's answer to each panel refresh, in order; the last one repeats.
	// Without it the client models a caller that predates the panel.
	const guideAnswers = guide === undefined ? undefined : [...guide];
	const panel = guideAnswers === undefined ? {} : {
		async guide(guideId, steps) {
			calls.push(["guide", steps.map(({ kind, state }) => `${kind}:${state}`)]);
			const answer = guideAnswers.length > 1 ? guideAnswers.shift() : guideAnswers[0];
			if (answer instanceof Error) throw answer;
			assert.match(guideId, /^setup-\d+-[a-z0-9]+$/u);
		},
		async hideGuide() { calls.push(["hideGuide"]); },
	};
	return {
		...panel,
		calls,
		socketPath: "/tmp/fixture.sock",
		appPath: () => "/tmp/fixture.app",
		async bundleId() { calls.push(["bundleId"]); return bundleId; },
		async running() { calls.push(["running"]); return true; },
		async launch() {
			calls.push(["launch"]);
			if (launchFails) throw helperUnreachableError("/tmp/fixture.sock");
		},
		async status() {
			calls.push(["status"]);
			// Each call consumes the next scripted answer, then repeats the last one.
			if (queue.length > 0) current = queue.shift();
			// A scripted Error models the helper dying between two reads.
			if (current instanceof Error) throw current;
			return current;
		},
		async restart() {
			calls.push(["restart"]);
			if (failRestart) throw new Error("stale helper");
		},
		async register(kind) {
			calls.push(["register", kind]);
			if (registerFails) throw new Error("register failed");
		},
		async openPane(kind) {
			calls.push(["openPane", kind]);
			if (paneFails) throw new Error("pane failed");
		},
		async resetGrants(kinds) { calls.push(["resetGrants", [...kinds]]); return bundleId; },
	};
}

test("already granted: no restart, no TCC write, no pane", async () => {
	const client = fakeClient({ statuses: [GRANTED] });
	const result = await preparePermissions(client);
	assert.deepEqual(result, { ready: true, status: GRANTED, reset: false, waited: false });
	assert.deepEqual(client.calls, [["running"], ["status"]]);
});

test("a restart can reveal a grant, so no row is removed", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, GRANTED] });
	const result = await preparePermissions(client);
	assert.equal(result.ready, true);
	assert.equal(result.reset, false);
	assert.deepEqual(client.calls, [["running"], ["status"], ["restart"], ["status"]]);
});

test("still missing after a fresh process: reset only the missing rows, then register before opening panes", async () => {
	const client = fakeClient({
		statuses: [{ accessibility: false, screenRecording: true }, { accessibility: false, screenRecording: true }],
	});
	const result = await preparePermissions(client, { timeoutMs: 0 });
	assert.equal(result.ready, false);
	assert.deepEqual(result.missing, ["accessibility"]);
	assert.deepEqual(client.calls, [
		["running"], ["status"], ["restart"], ["status"],
		["resetGrants", ["accessibility"]], ["restart"], ["register", "accessibility"], ["openPane", "accessibility"],
		["status"],
	]);
	assert.equal(result.reset, true);
});

test("waiting for the user succeeds once the toggles are on", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, { accessibility: true, screenRecording: false }, GRANTED] });
	const reports = [];
	const result = await preparePermissions(client, { timeoutMs: 5_000, pollMs: 1, sleep: async () => {}, report: (entry) => reports.push(entry) });
	assert.equal(result.ready, true);
	assert.equal(result.waited, true);
	assert.deepEqual(reports.map((entry) => entry.phase), ["waiting"]);
	assert.deepEqual(reports[0].missing, ["accessibility", "screenRecording"]);
	assert.equal(reports[0].bundleId, "com.injacency.fixture");
});

const HALF = { accessibility: true, screenRecording: false };
const afterRegister = (calls) => calls.slice(calls.findIndex(([name]) => name === "register") + 1);

test("guide steps mark the first missing kind as the one to act on", () => {
	const kinds = ["accessibility", "screenRecording"];
	assert.deepEqual(guideSteps(kinds, kinds), [{ kind: "accessibility", state: "current" }, { kind: "screenRecording", state: "pending" }]);
	assert.deepEqual(guideSteps(kinds, ["screenRecording"]), [{ kind: "accessibility", state: "granted" }, { kind: "screenRecording", state: "current" }]);
	assert.deepEqual(guideSteps(kinds, []), [{ kind: "accessibility", state: "granted" }, { kind: "screenRecording", state: "granted" }]);
	// A grant the user switched back off becomes the current step again.
	assert.deepEqual(guideSteps(kinds, ["accessibility"]), [{ kind: "accessibility", state: "current" }, { kind: "screenRecording", state: "granted" }]);
});

test("with the panel, panes open one at a time and follow the grants", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, MISSING_BOTH, HALF, GRANTED], guide: ["ok"] });
	const reports = [];
	const result = await preparePermissions(client, { timeoutMs: 5_000, pollMs: 1, sleep: async () => {}, report: (entry) => reports.push(entry) });
	assert.equal(result.ready, true);
	assert.equal(reports[0].guided, true);
	assert.deepEqual(afterRegister(client.calls), [
		["guide", ["accessibility:current", "screenRecording:pending"]],
		["openPane", "accessibility"],
		// Nothing granted yet: the refresh is only a heartbeat, the pane stays put.
		["status"], ["guide", ["accessibility:current", "screenRecording:pending"]],
		["status"], ["guide", ["accessibility:granted", "screenRecording:current"]],
		["register", "screenRecording"], ["openPane", "screenRecording"],
		// The finished panel is left for the helper to remove.
		["status"], ["guide", ["accessibility:granted", "screenRecording:granted"]],
	]);
});

test("a helper built before the panel keeps the old behaviour", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, GRANTED], guide: [new Error("Unknown command 'permissionGuide'")] });
	const reports = [];
	const result = await preparePermissions(client, { timeoutMs: 5_000, pollMs: 1, sleep: async () => {}, report: (entry) => reports.push(entry) });
	assert.equal(result.ready, true);
	assert.equal(reports[0].guided, false);
	assert.deepEqual(afterRegister(client.calls), [
		["guide", ["accessibility:current", "screenRecording:pending"]],
		["register", "screenRecording"],
		["openPane", "accessibility"], ["openPane", "screenRecording"],
		["status"],
	]);
});

test("a call that does not wait never shows a panel nobody would advance", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH], guide: ["ok"] });
	const reports = [];
	await preparePermissions(client, { timeoutMs: 0, report: (entry) => reports.push(entry) });
	assert.equal(reports[0].guided, false);
	assert.deepEqual(afterRegister(client.calls), [
		["register", "screenRecording"], ["openPane", "accessibility"], ["openPane", "screenRecording"], ["status"],
	]);
});

test("a missed panel refresh does not end the wait", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, HALF, GRANTED], guide: ["ok", new Error("helper is relaunching"), "ok"] });
	const result = await preparePermissions(client, { timeoutMs: 5_000, pollMs: 1, sleep: async () => {} });
	assert.equal(result.ready, true);
	// The pane still moved on although the panel missed that refresh.
	assert.deepEqual(afterRegister(client.calls).filter(([name]) => name === "openPane"), [["openPane", "accessibility"], ["openPane", "screenRecording"]]);
	assert.deepEqual(client.calls.at(-1), ["guide", ["accessibility:granted", "screenRecording:granted"]]);
});

test("the panel is removed when the wait ends without the grants", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH], guide: ["ok"] });
	const result = await preparePermissions(client, { timeoutMs: 20, pollMs: 5 });
	assert.equal(result.ready, false);
	assert.deepEqual(result.missing, ["accessibility", "screenRecording"]);
	assert.deepEqual(client.calls.at(-1), ["hideGuide"]);
	assert.equal(client.calls.filter(([name]) => name === "hideGuide").length, 1);
});

test("the panel is removed when the helper stays dead", async () => {
	const dead = helperUnreachableError("/tmp/fixture.sock");
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, dead, dead], guide: ["ok"] });
	const result = await preparePermissions(client, { timeoutMs: 5_000, pollMs: 1, sleep: async () => {} });
	assert.equal(result.unreachable, "/tmp/fixture.sock");
	assert.deepEqual(client.calls.at(-1), ["hideGuide"]);
});

test("the panel is removed when its first pane cannot be opened", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH], guide: ["ok"], paneFails: true });
	await assert.rejects(preparePermissions(client, { timeoutMs: 5_000, pollMs: 1, sleep: async () => {} }), /pane failed/);
	assert.deepEqual(afterRegister(client.calls), [
		["guide", ["accessibility:current", "screenRecording:pending"]], ["openPane", "accessibility"], ["hideGuide"],
	]);
});

test("a helper that dies after the panes open is relaunched once, never thrown", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, helperUnreachableError("/tmp/fixture.sock"), GRANTED] });
	const result = await preparePermissions(client, { timeoutMs: 0 });
	assert.equal(result.ready, true);
	assert.deepEqual(client.calls, [
		["running"], ["status"], ["restart"], ["status"],
		["resetGrants", ["accessibility", "screenRecording"]], ["restart"],
		["register", "accessibility"], ["register", "screenRecording"],
		["openPane", "accessibility"], ["openPane", "screenRecording"],
		["status"], ["launch"], ["status"],
	]);
});

test("a helper that stays dead is reported as unreachable after one relaunch", async () => {
	const dead = helperUnreachableError("/tmp/fixture.sock");
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH, dead, dead] });
	const result = await preparePermissions(client, { timeoutMs: 0 });
	assert.deepEqual(result, { ready: false, unreachable: "/tmp/fixture.sock", missing: ["accessibility", "screenRecording"] });
	assert.equal(client.calls.filter(([name]) => name === "launch").length, 1);
});

test("a helper that cannot start reports the socket instead of a raw connect error", async () => {
	const client = fakeClient({ statuses: [helperUnreachableError("/tmp/fixture.sock")], launchFails: true });
	const result = await preparePermissions(client);
	assert.deepEqual(result, { ready: false, unreachable: "/tmp/fixture.sock", missing: ["accessibility", "screenRecording"] });
	assert.deepEqual(client.calls, [["running"], ["status"], ["launch"]]);
});

test("a dead socket is an unreachable helper, not a raw connect error", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rotom-helper-dead-"));
	try {
		const socketPath = join(directory, "missing.sock");
		const error = await helperRequest(socketPath, "diagnostics").then(() => assert.fail("expected a rejection"), (failure) => failure);
		assert.equal(error.code, "helper_unreachable");
		assert.equal(error.socketPath, socketPath);
		assert.match(error.message, /没有响应/);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test("a helper that never exits is reported, never killed and never resets a grant", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH], failRestart: true });
	await assert.rejects(preparePermissions(client), /stale helper/);
	assert.deepEqual(client.calls, [["running"], ["status"], ["restart"]]);
});

test("a register failure surfaces before any pane claims success", async () => {
	const client = fakeClient({ statuses: [MISSING_BOTH, MISSING_BOTH], registerFails: true });
	await assert.rejects(preparePermissions(client), /register failed/);
	assert.equal(client.calls.some(([name]) => name === "openPane"), false);
});

test("read-only status reports an absent helper without touching anything", async () => {
	const client = { async status() { throw new Error("ENOENT"); }, socketPath: "/tmp/missing.sock" };
	assert.deepEqual(await readPermissions(client), { installed: false, status: undefined, missing: ["accessibility", "screenRecording"] });
	assert.equal(permissionSummary(undefined), "无法读取");
	assert.equal(permissionSummary({ accessibility: true, screenRecording: false }), "辅助功能：已授予；屏幕录制：缺失");
});

test("helper locations honour the helper's own overrides", () => {
	assert.deepEqual(
		helperLocations({ HOME: "/Users/test", PI_CU_SOCKET_PATH: "/tmp/custom.sock", PI_COMPUTER_USE_HELPER_APP_PATH: "/tmp/Custom.app" }),
		{ explicitAppPath: "/tmp/Custom.app", systemAppPath: "/Applications/pi-computer-use.app", userAppPath: "/Users/test/Applications/pi-computer-use.app", socketPath: "/tmp/custom.sock" },
	);
	assert.equal(helperLocations({ HOME: "/Users/test" }).socketPath, "/Users/test/Library/Caches/pi-computer-use/bridge.sock");
});

test("the wire request rejects an error reply and resolves a result", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rotom-helper-rpc-"));
	const socketPath = join(directory, "bridge.sock");
	const guideRequests = [];
	const server = createServer((socket) => {
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			const request = JSON.parse(chunk.trim());
			if (request.cmd === "permissionGuide") guideRequests.push(request);
			const reply = request.cmd === "checkPermissions"
				? { id: request.id, ok: true, result: { accessibility: true, screenRecording: false, source: { pid: 4242 } } }
				: request.cmd === "permissionGuide"
					? { id: request.id, ok: true, result: { accepted: true } }
					: { id: request.id, ok: false, error: { message: "no such command" } };
			socket.end(`${JSON.stringify(reply)}\n`);
		});
	});
	try {
		await new Promise((resolve) => server.listen(socketPath, resolve));
		const status = await helperRequest(socketPath, "checkPermissions");
		assert.deepEqual(status, { accessibility: true, screenRecording: false, source: { pid: 4242 } });
		await assert.rejects(helperRequest(socketPath, "shutdown"), /no such command/);
		const client = createHelperClient({ locations: { socketPath, userAppPath: "/tmp/App.app", systemAppPath: "/tmp/System.app" }, exec: () => ({ stdout: "", stderr: "", status: 0 }) });
		assert.deepEqual(await client.status(), { accessibility: true, screenRecording: false, pid: 4242 });
		// The panel request carries kinds and states only; the helper owns the wording.
		await client.guide("setup-1-a", guideSteps(["accessibility"], ["accessibility"]));
		await client.hideGuide("setup-1-a");
		assert.deepEqual(guideRequests.map(({ id, ...rest }) => rest), [
			{ cmd: "permissionGuide", action: "show", guideId: "setup-1-a", steps: [{ kind: "accessibility", state: "current" }] },
			{ cmd: "permissionGuide", action: "hide", guideId: "setup-1-a" },
		]);
	} finally {
		await new Promise((resolve) => server.close(resolve));
		await rm(directory, { recursive: true, force: true });
	}
});

test("tccutil receives one reset per missing kind and the installed bundle id", async () => {
	const resets = [];
	const client = createHelperClient({
		locations: { socketPath: "/tmp/none.sock", userAppPath: "/tmp/App.app", systemAppPath: "/tmp/System.app" },
		exec: (file, args) => {
			if (file === "/usr/bin/tccutil") { resets.push(args); return { stdout: "", stderr: "", status: 0 }; }
			if (file === "/usr/bin/plutil") return { stdout: "com.injacency.fixture\n", stderr: "", status: 0 };
			return { stdout: "", stderr: "", status: 1 };
		},
	});
	assert.equal(await client.resetGrants(["screenRecording"]), "com.injacency.fixture");
	assert.deepEqual(resets, [["reset", "ScreenCapture", "com.injacency.fixture"]]);
	await assert.rejects(client.resetGrants(["unknownKind"]), /未知的权限类型/);
});