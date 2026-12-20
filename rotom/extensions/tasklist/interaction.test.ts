import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/index.js";
import type { Component } from "../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js";
import { TASKLIST_TOOL as toolName } from "./model.ts";
import { allSteps, fixture, lines, step, testUI } from "./test-fixture.ts";

const mouse = (component: Component, x: number, y: number, type: "press" | "click" | "wheel" = "click", wheelDelta?: number) =>
	component.handleMouse?.({ x, y, screenX: x, screenY: y, type, button: type === "wheel" ? "none" : "left", width: 52, height: 8, shift: false, alt: false, ctrl: false, wheelDelta });

test("widget and card controls keep the same widget, pause unfinished work and discard stale plans", async t => {
	const h = await fixture(t);
	const widget = h.widgets[0]!;
	await h.run("Plan", allSteps);
	assert.match(lines(widget), /paused/);
	assert.match(lines(widget, 64), /1\/8.*1 failed.*1 skipped/);
	assert.match(lines(widget), /✓ 1 done/);
	assert.doesNotMatch(lines(widget), /Finished|Later three/);
	assert.equal(mouse(widget, 4, 1, "press")?.handled, true);
	mouse(widget, 4, 1);
	assert.match(lines(widget), /Finished/);
	mouse(widget, 4, 1);
	assert.doesNotMatch(lines(widget), /Finished/);
	assert.match(lines(widget), /○ 1 more/);
	assert.doesNotMatch(lines(widget), /show less/);
	const moreRow = widget.render(52).findIndex(line => line.includes("○ 1 more"));
	mouse(widget, 4, moreRow);
	assert.match(lines(widget), /Later three/);
	assert.match(lines(widget), /▴ show less/);
	assert.doesNotMatch(lines(widget), /○ 1 more/);
	const lessRow = widget.render(52).findIndex(line => line.includes("▴ show less"));
	mouse(widget, 4, lessRow);
	assert.doesNotMatch(lines(widget), /Later three|show less/);
	assert.match(lines(widget), /○ 1 more/);
	mouse(widget, 47, 0);
	assert.equal(widget.render(52).length, 1);
	assert.match(lines(widget, 100), /First active/);
	lines(widget);
	mouse(widget, 49, 0);
	assert.ok(widget.render(52).length > 1);
	mouse(widget, 51, 0);
	assert.equal(lines(widget), "");
	let card = h.card()!;
	assert.match(lines(card), /Finished/);
	card.handleInput?.("\x1b[B");
	assert.doesNotMatch(lines(card), /Finished/);
	card.handleInput?.("\x1b[6~");
	assert.match(lines(card), /Later three/);
	card.handleInput?.("\x1b[5~");
	assert.match(lines(card), /Finished/);
	mouse(card, 8, 2, "wheel", 2);
	assert.doesNotMatch(lines(card), /Finished/);
	mouse(card, 49, 0);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(h.card(), undefined);
	assert.equal(widget.render(52).length, 1);
	const cmd = h.session.prompt("/tasks");
	await new Promise(resolve => setImmediate(resolve));
	card = h.card()!;
	lines(card);
	mouse(card, 51, 0);
	await cmd;
	assert.ok(widget.render(52).length > 1);
	for (const key of ["\x1b", "q", "\x03"]) {
		const command = h.session.prompt("/tasks");
		await new Promise(resolve => setImmediate(resolve));
		assert.ok(h.card());
		h.card()?.handleInput?.(key);
		await command;
		assert.equal(h.card(), undefined);
	}
	const shortcut = h.extension.shortcuts.get("alt+t");
	assert.ok(shortcut);
	const opened = shortcut.handler({ mode: "tui", hasUI: true, ui: h.ui } as Parameters<typeof shortcut.handler>[0]);
	assert.ok(h.card());
	h.card()?.handleInput?.("q");
	await opened;
	await h.run("New prompt, same plan");
	assert.match(lines(widget), /First active/);
	await h.run("Second prompt without planning");
	assert.equal(lines(widget), "");
	await h.run("Plan complete", [step("All done now", "done"), step("Skipped", "skipped"), step("Failed", "failed")]);
	assert.equal(lines(widget), "");
	assert.equal(h.widgets.length, 1);
});

test("an interrupted run shows paused, then the next run shows active until it settles", async t => {
	const h = await fixture(t);
	const widget = h.widgets[0]!;
	let running = "";
	let entered!: () => void;
	let resume!: () => void;
	const reached = new Promise<void>(resolve => { entered = resolve; });
	const wait = new Promise<void>(resolve => { resume = resolve; });
	h.provider.setResponses([
		fauxAssistantMessage(fauxToolCall(toolName, { steps: [step("Interrupt step", "in_progress")] }), { stopReason: "toolUse" }),
		async () => {
			running = lines(widget);
			entered();
			await wait;
			return fauxAssistantMessage("");
		},
	]);
	const prompt = h.session.prompt("Start work");
	await reached;
	const aborted = h.session.abort();
	resume();
	await Promise.all([aborted, prompt]);
	assert.match(running, /◉ Interrupt step/);
	assert.doesNotMatch(running, /paused/);
	assert.match(lines(widget), /paused/);
	let resumed = "";
	h.provider.setResponses([() => { resumed = lines(widget); return fauxAssistantMessage("Stopped again"); }]);
	await h.session.prompt("Continue work");
	assert.match(resumed, /◉ Interrupt step/);
	assert.match(lines(widget), /paused/);
});

test("an open card follows updates and pauses in the same Pi run", async t => {
	const h = await fixture(t);
	await h.run("Initial plan", [step("Old step", "in_progress")]);
	const started = Promise.withResolvers<void>();
	const update = Promise.withResolvers<void>();
	const updated = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	h.provider.setResponses([
		async () => {
			started.resolve();
			await update.promise;
			const steps = [...allSteps.slice(0, -1), step("New final step", "in_progress")];
			return fauxAssistantMessage(fauxToolCall(toolName, { steps }), { stopReason: "toolUse" });
		},
		async () => { updated.resolve(); await finish.promise; return fauxAssistantMessage("Finished"); },
	]);
	const prompt = h.session.prompt("Revise the plan");
	let opened: Promise<void> | void;
	try {
		await Promise.race([started.promise, prompt]);
		const shortcut = h.extension.shortcuts.get("alt+t")!;
		opened = shortcut.handler({ mode: "tui", hasUI: true, ui: h.ui } as Parameters<typeof shortcut.handler>[0]);
		const card = h.card()!;
		assert.match(lines(card), /◉ Old step/);
		const beforeUpdate = h.renders();
		update.resolve();
		await Promise.race([updated.promise, prompt]);
		assert.ok(h.renders() > beforeUpdate, "updating steps requests a redraw");
		// Page down before the next render: movement must also read the new step count.
		card.handleInput?.("\x1b[6~");
		assert.match(lines(card), /◉ New final step/);
		assert.doesNotMatch(lines(card), /Old step|paused/);
		const beforeEnd = h.renders();
		finish.resolve();
		await prompt;
		assert.ok(h.renders() > beforeEnd, "ending the run requests a redraw");
		assert.match(lines(card), /paused/);
		assert.match(lines(card), /○ New final step/);
		assert.equal(h.widgets.length, 1);
	} finally {
		update.resolve();
		finish.resolve();
		h.card()?.handleInput?.("q");
		await Promise.all([prompt, opened]);
	}
});

test("rebinding the same Pi session mounts the widget and opens the card in the current UI", async t => {
	const h = await fixture(t);
	await h.run("Prepare for rebind", [step("Restored step", "in_progress")]);
	const next = testUI();
	await h.session.bindExtensions({ mode: "tui", uiContext: next.ui });
	assert.equal(next.widgets.length, 1);
	assert.equal(h.widgets.length, 1);
	assert.deepEqual(h.session.getActiveToolNames().filter(name => name === toolName), [toolName]);
	const widget = next.widgets[0]!;
	assert.match(lines(widget), /Restored step/);
	const beforeUpdate = next.renders();
	const previousRenders = h.renders();
	await h.run("Update after rebind", [step("Current step", "in_progress")]);
	assert.match(lines(widget), /Current step/);
	assert.ok(next.renders() > beforeUpdate);
	assert.equal(h.renders(), previousRenders);
	assert.equal(next.widgets.length, 1);
	mouse(widget, 51, 0);
	try {
		assert.equal(h.card(), undefined);
		assert.match(lines(next.card()), /Current step/);
	} finally {
		(h.card() ?? next.card())?.handleInput?.("q");
	}
});
