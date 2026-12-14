import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalRuntime } from "../src/runtime.js";
import { registerGoalTools } from "../src/tools.js";
import {
	activateGoalTools,
	canActivateGoalTools,
	deactivateGoalTools,
	GOAL_TOOL_NAMES,
	goalToolsAvailable,
} from "../src/tool-policy.js";

test("all four goal tools register with defaultActive: false and truthful opt-in review copy", (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "rotom-goal-policy-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const tools = new Map<string, any>();
	const pi: any = {
		events: new EventEmitter(),
		registerTool: (d: any) => tools.set(d.name, d),
		getActiveTools: () => [],
		appendEntry() {},
		sendMessage() {},
		sendUserMessage() {},
	};
	const runtime = new GoalRuntime(pi);
	registerGoalTools(pi, runtime);
	assert.equal(tools.size, 4);
	for (const name of GOAL_TOOL_NAMES) {
		assert.equal(tools.get(name)?.defaultActive, false, `${name} must default to inactive`);
	}
	const completeDesc = tools.get("goal_complete")?.description ?? "";
	assert.match(completeDesc, /Completion review is off by default/);
	assert.match(completeDesc, /when completionReview is enabled/);
	assert.doesNotMatch(completeDesc, /By default this submits/i);
});

test("tool-policy activates registered tools, respects allowlist/exclusions, and preserves pinned tools", () => {
	let active = ["read", "bash"];
	let registered = ["read", "bash", ...GOAL_TOOL_NAMES];
	const pi = {
		getActiveTools: () => [...active],
		getAllTools: () => registered.map((name) => ({ name })) as any,
		setActiveTools: (names: string[]) => {
			active = names.filter((n) => registered.includes(n));
		},
	};

	assert.equal(goalToolsAvailable(pi), false);
	assert.equal(canActivateGoalTools(pi), true);
	assert.equal(activateGoalTools(pi), true);
	assert.deepEqual(active, ["read", "bash", ...GOAL_TOOL_NAMES]);

	// Deactivate respects pinned tools.
	deactivateGoalTools(pi, new Set(["goal_complete"]));
	assert.deepEqual(active, ["read", "bash", "goal_complete"]);
	deactivateGoalTools(pi);
	assert.deepEqual(active, ["read", "bash"]);

	// Missing required tool in registered set prevents partial activation.
	registered = ["read", "bash", "goal_complete", "goal_blocked", "goal_wait"];
	assert.equal(canActivateGoalTools(pi), false);
	assert.equal(activateGoalTools(pi), false);
	assert.deepEqual(active, ["read", "bash"]);
});
