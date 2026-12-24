import assert from "node:assert/strict";
import test from "node:test";
import { helperUnreachableError } from "../../../runtime/helper-permissions.mjs";
import { registerComputerSetupCommand, registerComputerSetupNudge } from "./setup.ts";

function fakePi() {
	const commands = new Map<string, any>();
	const handlers = new Map<string, any>();
	return {
		commands,
		handlers,
		registerCommand(name: string, options: any) { commands.set(name, options); },
		on(event: string, handler: any) { handlers.set(event, handler); },
	};
}

function fakeCtx(notices: Array<[string, string?]>) {
	return {
		hasUI: true,
		ui: { notify: (message: string, level?: string) => notices.push([message, level]) },
	};
}

function grantedClient() {
	const calls: string[] = [];
	return {
		calls,
		socketPath: "/tmp/fixture.sock",
		async status() { calls.push("status"); return { accessibility: true, screenRecording: true }; },
		async running() { calls.push("running"); return true; },
		async restart() { calls.push("restart"); },
		async register() { calls.push("register"); },
		async openPane() { calls.push("openPane"); },
		async resetGrants() { calls.push("resetGrants"); return "com.injacency.fixture"; },
		async bundleId() { return "com.injacency.fixture"; },
	};
}

test("/computer-setup --check only reads and reports the two toggles", async () => {
	const pi = fakePi();
	const notices: Array<[string, string?]> = [];
	const client = grantedClient();
	registerComputerSetupCommand(pi as any, {
		client,
		platform: "darwin",
		cuaDriverStatus: async () => ({ status: "not_detected" }),
	});
	assert.deepEqual([...pi.commands.keys()], ["computer-setup"]);
	assert.equal(pi.commands.get("computer-setup").getArgumentCompletions("").length, 1);
	await pi.commands.get("computer-setup").handler("--check", fakeCtx(notices));
	assert.deepEqual(client.calls, ["status"]);
	assert.match(notices[0][0], /辅助功能：已授予；屏幕录制：已授予/);
	assert.match(notices[0][0], /CuaDriver\.app：未检测到/);
	assert.equal(notices[0][1], "info");
});

test("/computer-setup --check reports CuaDriver.app detection without downloading or opening dialogs", async () => {
	const cases = [
		[{ status: "ready", binaryPath: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver" } as const, /CuaDriver\.app：已检测到且授权就绪/, "info"],
		[{ status: "permissions_missing" } as const, /缺少辅助功能或屏幕录制授权.*回退 Swift helper/, "info"],
		[{ status: "unavailable", detail: "startup timeout" } as const, /只读授权检查失败.*startup timeout/, "info"],
	] as const;
	for (const [cuaStatus, pattern, level] of cases) {
		const pi = fakePi();
		const notices: Array<[string, string?]> = [];
		registerComputerSetupCommand(pi as any, {
			client: grantedClient(),
			platform: "darwin",
			cuaDriverStatus: async () => ({ ...cuaStatus }),
		});
		await pi.commands.get("computer-setup").handler("--check", fakeCtx(notices));
		assert.match(notices[0][0], pattern);
		assert.equal(notices[0][1], level);
	}
});

test("/computer-setup repairs the grants and reports the honest outcome", async () => {
	const pi = fakePi();
	const notices: Array<[string, string?]> = [];
	const calls: string[] = [];
	let status = 0;
	const client = {
		socketPath: "/tmp/fixture.sock",
		async status() { calls.push(`status:${status}`); status += 1; return { accessibility: false, screenRecording: false }; },
		async running() { calls.push("running"); return true; },
		async restart() { calls.push("restart"); },
		async register() { calls.push("register"); },
		async openPane(kind: string) { calls.push(`pane:${kind}`); },
		async resetGrants(kinds: string[]) { calls.push(`reset:${kinds.join(",")}`); return "com.injacency.fixture"; },
		async bundleId() { return "com.injacency.fixture"; },
	};
	registerComputerSetupCommand(pi as any, { client, platform: "darwin", timeoutMs: 0 });
	await pi.commands.get("computer-setup").handler("", fakeCtx(notices));
	assert.deepEqual(calls, ["running", "status:0", "restart", "status:1", "reset:accessibility,screenRecording", "restart", "register", "register", "pane:accessibility", "pane:screenRecording", "status:2"]);
	assert.equal(notices.some(([message]) => message.includes("隐私与安全性 → 辅助功能")), true);
	assert.equal(notices.at(-1)?.[1], "warning");
	assert.match(notices.at(-1)?.[0] ?? "", /仍缺少授权：辅助功能、屏幕录制/);
});

test("/computer-setup reports a dead helper instead of a raw connect error", async () => {
	const pi = fakePi();
	const notices: Array<[string, string?]> = [];
	const client = {
		socketPath: "/tmp/fixture.sock",
		async status() { throw helperUnreachableError("/tmp/fixture.sock"); },
		async running() { return true; },
		async launch() { throw helperUnreachableError("/tmp/fixture.sock"); },
	};
	registerComputerSetupCommand(pi as any, { client, platform: "darwin", timeoutMs: 0 });
	await pi.commands.get("computer-setup").handler("", fakeCtx(notices));
	assert.equal(notices.length, 1);
	assert.equal(notices[0][1], "warning");
	assert.match(notices[0][0], /没有响应/);
	assert.match(notices[0][0], /\/tmp\/fixture\.sock/);
	assert.doesNotMatch(notices[0][0], /已就绪|仍缺少授权/);
});

test("a non-macOS host and a headless session are declined, not guessed", async () => {
	const pi = fakePi();
	const notices: Array<[string, string?]> = [];
	registerComputerSetupCommand(pi as any, { client: grantedClient(), platform: "linux" });
	await pi.commands.get("computer-setup").handler("", fakeCtx(notices));
	assert.match(notices[0][0], /只在 macOS 上可用/);

	const second = fakePi();
	registerComputerSetupCommand(second as any, { client: grantedClient(), platform: "darwin" });
	await assert.rejects(second.commands.get("computer-setup").handler("", { hasUI: false, ui: { notify() {} } }), /需要交互界面/);
});

test("the session-start nudge fires once, only for an installed helper that cannot use the desktop", async () => {
	const notices: Array<[string, string?]> = [];
	const pi = fakePi();
	const client = {
		socketPath: "/tmp/fixture.sock",
		async status() { return { accessibility: false, screenRecording: true }; },
	};
	registerComputerSetupNudge(pi as any, { client, platform: "darwin" });
	await pi.handlers.get("session_start")({}, fakeCtx(notices));
	await pi.handlers.get("session_start")({}, fakeCtx(notices));
	assert.equal(notices.length, 1);
	assert.match(notices[0][0], /缺少系统授权（辅助功能）/);
	assert.match(notices[0][0], /\/computer-setup/);

	const quiet: Array<[string, string?]> = [];
	const absentPi = fakePi();
	registerComputerSetupNudge(absentPi as any, { client: { socketPath: "/tmp/missing.sock", async status() { throw new Error("ENOENT"); } }, platform: "darwin" });
	await absentPi.handlers.get("session_start")({}, fakeCtx(quiet));
	assert.equal(quiet.length, 0);

	const grantedNotices: Array<[string, string?]> = [];
	const grantedPi = fakePi();
	registerComputerSetupNudge(grantedPi as any, { client: grantedClient(), platform: "darwin" });
	await grantedPi.handlers.get("session_start")({}, fakeCtx(grantedNotices));
	assert.equal(grantedNotices.length, 0);
});