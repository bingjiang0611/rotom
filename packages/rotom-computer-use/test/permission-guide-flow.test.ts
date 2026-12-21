import assert from "node:assert/strict";
import test from "node:test";
import { ensurePermissions, guideSteps, type PermissionBridge, type PermissionStatus } from "../src/permissions.ts";

const NONE: PermissionStatus = { accessibility: false, screenRecording: false };
const HALF: PermissionStatus = { accessibility: true, screenRecording: false };
const ALL: PermissionStatus = { accessibility: true, screenRecording: true };
const OPEN_AX = "Open Accessibility Settings (missing)";
const OPEN_SR = "Open Screen Recording Settings (missing)";

/** "wait" keeps the menu open until something closes it; a string is the user's pick. */
type MenuStep = "wait" | string;

function harness({ statuses, menu, guide }: { statuses: PermissionStatus[]; menu: MenuStep[]; guide?: "ok" | "rejected" }) {
	const calls: string[] = [];
	const notices: string[] = [];
	const queue = [...statuses];
	let current = statuses[0];
	const ctx = {
		hasUI: true,
		ui: {
			notify(message: string) { notices.push(message); },
			select(_title: string, options: string[], opts?: { signal?: AbortSignal }) {
				const step = menu.shift() ?? "wait";
				calls.push(`menu:${options.filter((option) => option.startsWith("Open")).length}`);
				if (step !== "wait") return Promise.resolve(step);
				return new Promise<string | undefined>((resolve) => {
					if (opts?.signal?.aborted) return resolve(undefined);
					opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
				});
			},
		},
	};
	const bridge: PermissionBridge = {
		kinds: [
			{ kind: "accessibility", openOption: OPEN_AX },
			{ kind: "screenRecording", openOption: OPEN_SR },
		],
		copy: {
			nonInteractiveError: () => "non-interactive",
			prompt: () => "prompt",
			incompleteError: () => "setup is incomplete",
			readyMessage: "ready",
			stillMissing: () => "still missing",
		},
		async checkPermissions() {
			if (queue.length > 0) current = queue.shift()!;
			return current;
		},
		async registerPermissions(kind) { calls.push(kind ? `register:${kind}` : "register"); },
		async openPermissionPane(kind) { calls.push(`pane:${kind}`); },
		async restartHelper() { calls.push("restart"); },
		pollMs: 1,
		sleep: () => new Promise((resolve) => setImmediate(resolve)),
		...(guide === undefined ? {} : {
			guide: {
				async show(steps) {
					calls.push(`guide:${steps.map(({ state }) => state[0]).join("")}`);
					if (guide === "rejected") throw new Error("Unknown command 'permissionGuide'");
				},
				async hide() { calls.push("hide"); },
			},
		}),
	};
	return { calls, notices, ctx: ctx as any, bridge };
}

/** Consecutive repeats collapse: how often a heartbeat lands depends on timing. */
const squash = (calls: string[]) => calls.filter((call, index) => call !== calls[index - 1]);

test("guide steps put the first missing kind on the current step", () => {
	const kinds = ["accessibility", "screenRecording"] as const;
	assert.deepEqual(guideSteps([...kinds], ["screenRecording"]), [{ kind: "accessibility", state: "granted" }, { kind: "screenRecording", state: "current" }]);
	assert.deepEqual(guideSteps([...kinds], [...kinds]).map(({ state }) => state), ["current", "pending"]);
});

test("without a panel the menu flow is unchanged", async () => {
	const { calls, ctx, bridge } = harness({ statuses: [NONE, ALL], menu: [OPEN_AX, "Recheck (restarts helper)"] });
	const status = await ensurePermissions(ctx, bridge, "/tmp/helper.app");
	assert.deepEqual(status, ALL);
	assert.deepEqual(calls, ["register:accessibility", "register:screenRecording", "menu:2", "pane:accessibility", "menu:2", "restart"]);
});

test("a helper that cannot draw the panel keeps the menu flow and opens nothing by itself", async () => {
	const { calls, ctx, bridge } = harness({ statuses: [NONE, ALL], menu: [OPEN_AX, "Recheck (restarts helper)"], guide: "rejected" });
	await ensurePermissions(ctx, bridge, "/tmp/helper.app");
	assert.deepEqual(calls, ["register:accessibility", "guide:cp", "register:screenRecording", "menu:2", "pane:accessibility", "menu:2", "restart"]);
});

test("with the panel, grants are picked up without Recheck and panes follow them", async () => {
	const { calls, notices, ctx, bridge } = harness({ statuses: [NONE, NONE, HALF, ALL], menu: ["wait", "wait"], guide: "ok" });
	const status = await ensurePermissions(ctx, bridge, "/tmp/helper.app");
	assert.deepEqual(status, ALL);
	assert.deepEqual(squash(calls), [
		"register:accessibility", "guide:cp", "pane:accessibility",
		"menu:2", "guide:cp", "guide:gc", "register:screenRecording", "pane:screenRecording",
		// The menu is redrawn with only the option that is still missing.
		"menu:1", "guide:gg",
	]);
	assert.equal(calls.includes("restart"), false);
	assert.deepEqual(notices, ["ready"]);
});

test("Cancel removes the panel and reports the setup as incomplete", async () => {
	const { calls, ctx, bridge } = harness({ statuses: [NONE], menu: ["Cancel"], guide: "ok" });
	await assert.rejects(ensurePermissions(ctx, bridge, "/tmp/helper.app"), /setup is incomplete/);
	assert.equal(calls.at(-1), "hide");
});

test("an aborted tool call removes the panel and does not wait for the menu", async () => {
	const { calls, ctx, bridge } = harness({ statuses: [NONE], menu: ["wait"], guide: "ok" });
	const controller = new AbortController();
	const pending = ensurePermissions(ctx, bridge, "/tmp/helper.app", controller.signal);
	setTimeout(() => controller.abort(), 5);
	await assert.rejects(pending, /aborted/);
	assert.equal(calls.at(-1), "hide");
});

test("a Recheck that still misses a grant redraws the panel in the restarted helper", async () => {
	const { calls, ctx, bridge } = harness({ statuses: [NONE, NONE, NONE, HALF, ALL], menu: ["Recheck (restarts helper)", "wait"], guide: "ok" });
	await ensurePermissions(ctx, bridge, "/tmp/helper.app");
	const afterRestart = calls.slice(calls.indexOf("restart") + 1);
	assert.equal(afterRestart[0], "guide:cp");
	assert.equal(calls.at(-1), "guide:gg");
});
