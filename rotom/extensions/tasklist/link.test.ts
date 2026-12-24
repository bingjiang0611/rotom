import assert from "node:assert/strict";
import test from "node:test";
import type { Component } from "../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js";
import { attachJobs, CLAIMED_JOBS, jobIdsIn, RUNNING_JOBS, type AttachedJob } from "./link.ts";
import { fixture, lines, step } from "./test-fixture.ts";

const mouse = (component: Component, x: number, y: number) =>
	component.handleMouse?.({ x, y, screenX: x, screenY: y, type: "click", button: "left", width: 80, height: 8, shift: false, alt: false, ctrl: false });

const job = (id: string, command = "rotom -p"): AttachedJob => ({ id, command, elapsed: "1m15s", detail: " · Computing" });

test("job ids are read from a title, and the first step that names a running job owns it", () => {
	assert.deepEqual(jobIdsIn("并行修复（job25 CU + job26 Browser）"), ["job25", "job26"]);
	assert.deepEqual(jobIdsIn("myjob25 and job"), []);
	const steps = [{ title: "First job25" }, { title: "Again job25 and job9" }];
	const attached = attachJobs(steps, [job("job25"), job("job9"), job("job3")]);
	assert.deepEqual([...(attached.get(0) ?? []).map(row => row.id)], ["job25"]);
	assert.deepEqual([...(attached.get(1) ?? []).map(row => row.id)], ["job9"]);
	assert.equal(attached.has(2), false);
});

test("a paused step that names running jobs stays active and nests those jobs", async t => {
	const opened: string[] = [];
	(globalThis as Record<symbol, unknown>)[RUNNING_JOBS] = {
		list: () => [job("job25"), job("job26"), job("job99", "dev-server")],
		subscribe: () => () => {},
		open: (id: string) => { opened.push(id); },
		nudge() {},
	};
	t.after(() => { delete (globalThis as Record<symbol, unknown>)[RUNNING_JOBS]; });
	const h = await fixture(t);
	const widget = h.widgets[0]!;
	await h.run("Plan", [step("并行修复（job25 CU + job26 Browser）", "in_progress"), step("合入修复")]);
	const text = lines(widget, 100);
	assert.doesNotMatch(text, /paused/);
	assert.match(text, /◉ 并行修复（job25 CU \+ job26 Browser）/);
	assert.match(text, /│ ├ ⏵ job25 rotom -p · 1m15s · Computing/);
	assert.match(text, /│ └ ⏵ job26 rotom -p · 1m15s · Computing/);
	assert.match(text, /└ ○ 合入修复/);
	assert.doesNotMatch(text, /job99|dev-server/);
	assert.deepEqual([...(globalThis as Record<symbol, () => Set<string>>)[CLAIMED_JOBS]()].sort(), ["job25", "job26"]);
	mouse(widget, 4, 2);
	assert.deepEqual(opened, ["job25"]);
});

test("an in-progress step with no named running job still shows paused", async t => {
	(globalThis as Record<symbol, unknown>)[RUNNING_JOBS] = {
		list: () => [job("job99", "dev-server")],
		subscribe: () => () => {},
	};
	t.after(() => { delete (globalThis as Record<symbol, unknown>)[RUNNING_JOBS]; });
	const h = await fixture(t);
	await h.run("Plan", [step("Still waiting", "in_progress")]);
	const text = lines(h.widgets[0], 80);
	assert.match(text, /paused/);
	assert.match(text, /○ Still waiting/);
	assert.doesNotMatch(text, /job99/);
	assert.equal((globalThis as Record<symbol, () => Set<string>>)[CLAIMED_JOBS]().size, 0);
});
