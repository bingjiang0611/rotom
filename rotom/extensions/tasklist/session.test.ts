import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initTheme, SessionManager, ToolExecutionComponent } from "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/index.js";
import { decodeProbeBody } from "../../../experiments/qoder-provider/probe-wire.mjs";
import { legacyBody } from "../qoder/legacy.mjs";
import { buildQoderPayload } from "../qoder/messages.mjs";
import { copy } from "./copy.ts";
import { TASKLIST_TOOL as toolName } from "./model.ts";
import { allSteps, fixture, lines, step } from "./test-fixture.ts";

test("update_steps exposes only portable schema constraints and rejects invalid input in execute", async t => {
	const h = await fixture(t);
	const { definition } = h.extension.tools.get(toolName)!;
	const ctx = { mode: "tui" } as Parameters<typeof definition.execute>[4];
	for (const [label, steps] of Object.entries({
		empty: [step("")],
		blank: [step(" \u3000 ")],
		newline: [step("a\nb")],
		trailingNewline: [step("a\n")],
		control: [step("a\x1bb")],
		format: [step("a\u200bb")],
		lineSeparator: [step("a\u2028b")],
		paragraphSeparator: [step("a\u2029b")],
		tooLong: [step("😀".repeat(141))],
		tooMany: Array.from({ length: 13 }, () => step("a")),
		badStatus: [step("a", "other")],
	})) {
		await assert.rejects(() => definition.execute("invalid", { steps }, undefined, undefined, ctx),
			/^Error: Expected up to 12 steps with nonblank single-line titles of 1–140 characters and valid statuses, or 1–12 updates with a 1-based index and title or status\.$/, label);
	}
	const parameters = JSON.parse(JSON.stringify(definition.parameters));
	assert.equal(parameters.additionalProperties, false);
	assert.deepEqual(Object.keys(parameters.properties).sort(), ["steps", "updates"]);
	assert.equal(parameters.properties.steps.type, "array");
	assert.equal(parameters.properties.steps.maxItems, 12);
	assert.deepEqual(parameters.properties.steps.items.required, ["title", "status"]);
	assert.equal(parameters.properties.steps.items.properties.title.maxLength, 140);
	assert.deepEqual(parameters.properties.steps.items.properties.status.enum, ["pending", "in_progress", "done", "skipped", "failed"]);
	assert.equal(parameters.properties.updates.type, "array");
	assert.equal(parameters.properties.updates.minItems, 1);
	assert.equal(parameters.properties.updates.maxItems, 12);
	assert.deepEqual(parameters.properties.updates.items.required, ["index"]);
	assert.equal(parameters.properties.updates.items.properties.index.minimum, 1);
	assert.equal(parameters.properties.updates.items.properties.index.maximum, 12);
	assert.equal(parameters.properties.updates.items.properties.title.maxLength, 140);
});

test("real Pi validates, replaces, persists and renders independent snapshots with errors visible", async t => {
	const h = await fixture(t);
	assert.equal(h.widgets.length, 1);
	assert.deepEqual(h.widgets[0]?.render(52), []);
	assert.equal(h.extension.handlers.has("context"), false);
	const registered = h.extension.tools.get(toolName)!;
	assert.equal(registered.definition.exposure, "model-only");
	assert.equal(registered.definition.renderShell, "self");
	const first = await h.run("Make a plan", allSteps);
	assert.ok(first?.role === "toolResult" && !first.isError);
	assert.deepEqual(first.details, { steps: allSteps });
	assert.deepEqual(first.content, [{ type: "text", text: "Updated: 1/8 done." }]);
	const second = await h.run("Replace the plan", [step("Replacement")]);
	assert.ok(second?.role === "toolResult" && !second.isError);
	assert.deepEqual(second.details, { steps: [step("Replacement")] });
	assert.match(lines(h.widgets[0]), /Replacement/);
	assert.doesNotMatch(lines(h.widgets[0]), /First active/);
	// Use Pi's actual transcript row, not the renderer callback alone.
	initTheme("dark");
	const display = new ToolExecutionComponent(toolName, first.toolCallId, { steps: allSteps }, undefined, registered.definition, h.tui, h.cwd);
	display.updateResult(first);
	assert.deepEqual(display.render(52), []);
	display.setExpanded(true);
	assert.match(lines(display), /First active/);
	assert.doesNotMatch(lines(display), /Replacement/);
	for (const invalid of [[step("")], [step(" ")], [step("a".repeat(141))], [step("a\nb")], [step("a\u2028b")], [step("\x1b[2J")], Array.from({length: 13}, () => step("a")), [step("a", "other")]]) {
		const error = await h.run("Try invalid steps", invalid);
		assert.ok(error?.role === "toolResult" && error.isError, JSON.stringify(invalid));
		display.setExpanded(false);
		display.updateResult(error);
		assert.match(lines(display), /Validation failed|Expected up to 12/);
	}
	const cleared = await h.run("Clear the plan", []);
	assert.ok(cleared?.role === "toolResult" && !cleared.isError);
	assert.deepEqual(cleared.details, { steps: [] });
	assert.deepEqual(cleared.content, [{ type: "text", text: "Task list cleared." }]);
	assert.equal(lines(h.widgets[0]), "");
	assert.equal(h.widgets.length, 1);
	assert.ok(h.renders() > 1);
});

test("branch navigation, compaction, fork and reload restore only the selected snapshot", async t => {
	const h = await fixture(t);
	await h.run("Root prompt", [step("Root snapshot", "in_progress")]);
	const root = h.manager.getLeafId()!;
	await h.run("Changed prompt", [step("Other branch")]);
	const other = h.manager.getLeafId()!;
	await h.session.navigateTree(root);
	assert.match(lines(h.widgets[0]), /paused.*\n.*Root snapshot/);
	await h.session.navigateTree(other);
	assert.match(lines(h.widgets[0]), /Other branch/);
	const compacted = h.manager.appendCompaction("Earlier dialogue compacted", null, 200);
	assert.ok(!h.manager.buildSessionContext().messages.some(m => m.role === "toolResult" && m.toolName === toolName));
	await h.session.navigateTree(root);
	await h.session.navigateTree(compacted);
	assert.match(lines(h.widgets[0]), /Other branch/);
	const forkPath = h.manager.createBranchedSession(root);
	assert.ok(forkPath);
	const fork = await fixture(t, { restore: () => SessionManager.open(forkPath) });
	assert.match(lines(fork.widgets[0]), /Root snapshot/);
	assert.doesNotMatch(lines(fork.widgets[0]), /Other branch/);
	fork.session.setActiveToolsByName(["read"]);
	await fork.session.reload();
	assert.deepEqual(fork.session.getActiveToolNames(), ["read"], "reload must keep a runtime-disabled checklist disabled");
	await h.session.reload();
	assert.ok(h.session.getActiveToolNames().includes(toolName));
	assert.match(lines(h.widgets.at(-1)), /Root snapshot/, "reload follows the fork selected by the session manager");
});

test("with a real Pi session, mode, opt-out and explicit tool selection govern registration", async t => {
	for (const mode of ["print", "json", "rpc"] as const) {
		const h = await fixture(t, { mode, cli: ["--tools", toolName] });
		assert.equal(h.session.getAllTools().some(tool => tool.name === toolName), false, mode);
		assert.equal(h.widgets.length, 0, mode);
	}
	for (const cli of [["--tools", "read"], ["--exclude-tools", "update_*"], ["--no-tools"]]) {
		const h = await fixture(t, { cli });
		assert.equal(h.session.getActiveToolNames().includes(toolName), false, cli.join(" "));
		assert.equal(h.widgets.length, 0);
	}
	const named = await fixture(t, { cli: ["--tools", toolName] });
	assert.deepEqual(named.session.getActiveToolNames(), [toolName]);
	const oldArgs = process.argv;
	try {
		process.argv = [...oldArgs.slice(0, 2), "--tools", `-${toolName}`];
		const excluded = await fixture(t, { cli: ["--tools", `-${toolName}`] });
		assert.equal(excluded.session.getActiveToolNames().includes(toolName), false);
	} finally { process.argv = oldArgs; }
	for (const value of ["0", "false", "no"]) {
		const previous = process.env.ROTOM_TASKLIST;
		process.env.ROTOM_TASKLIST = value;
		try {
			const h = await fixture(t, { cli: ["--tools", toolName] });
			assert.deepEqual(h.session.getActiveToolNames(), []);
			assert.equal(h.extension.commands.has("tasks"), false);
			assert.equal(h.widgets.length, 0);
		} finally {
			if (previous === undefined) delete process.env.ROTOM_TASKLIST;
			else process.env.ROTOM_TASKLIST = previous;
		}
	}
});

test("Task List leaves the leading Pi system message and Qoder COSY's user text intact", async t => {
	const h = await fixture(t);
	const entry = { id: "dfmodel", name: "Fixture", enabled: true, reviewed: true, format: "openai", input: ["text"], reportedContextWindow: 32_000, contextWindow: 32_000 };
	const requests: Array<{ first: unknown; text: string; system: string }> = [];
	const capture = (context: Parameters<FauxResponseFactory>[0]) => {
		const payload = buildQoderPayload(entry, context);
		const body = decodeProbeBody(legacyBody(payload, entry, "fixture-request", "fixture-session"));
		requests.push({ first: structuredClone(context.messages[0]), text: body.chat_context.text, system: body.system });
	};
	h.provider.setResponses([
		context => { capture(context); return fauxAssistantMessage(fauxToolCall(toolName, { steps: [step("Plan work")] }), { stopReason: "toolUse" }); },
		context => { capture(context); return fauxAssistantMessage("Done"); },
	]);
	await h.session.prompt("Use this exact user text.");
	assert.equal(requests.length, 2, JSON.stringify(h.session.messages.at(-1)));
	assert.deepEqual(requests[1], requests[0]);
	assert.equal(requests[0]?.text, "Use this exact user text.");
});

test("a checklist update is dispatched while an ordinary tool in the same batch is still waiting", async t => {
	const fixtureDir = mkdtempSync(join(tmpdir(), "rotom-tasklist-parallel-"));
	t.after(() => rmSync(fixtureDir, { recursive: true, force: true }));
	const sibling = join(fixtureDir, "sibling.mjs");
	writeFileSync(sibling, `export default function(pi) {
		let finish;
		pi.on("tool_execution_end", event => { if (event.toolName === "update_steps") finish?.(); });
		pi.registerTool({ name: "fixture_wait", label: "Wait", description: "Wait for concurrent checklist", parameters: { type: "object" },
			execute: () => new Promise((resolve, reject) => {
				const timeout = setTimeout(() => reject(new Error("Checklist did not run concurrently")), 800);
				finish = () => { clearTimeout(timeout); resolve({ content: [{ type: "text", text: "Checklist ran concurrently" }], details: {} }); };
			}) });
	}`);
	const h = await fixture(t, { extra: [sibling] });
	h.provider.setResponses([
		fauxAssistantMessage([fauxToolCall("fixture_wait", {}), fauxToolCall(toolName, { steps: [step("Parallel step")] })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Both finished."),
	]);
	await h.session.prompt("Run both tools");
	const results = h.session.messages.filter(m => m.role === "toolResult");
	assert.equal(results.length, 2);
	assert.ok(results.every(m => !m.isError));
	assert.deepEqual(results.find(m => m.toolName === "fixture_wait")?.content, [{ type: "text", text: "Checklist ran concurrently" }]);
});

test("update_steps supports incremental updates, 140-char titles and static prompt guidelines", async t => {
	const h = await fixture(t);
	const registered = h.extension.tools.get(toolName)!;
	assert.deepEqual(registered.definition.promptGuidelines, [copy.guideline]);
	assert.equal(h.extension.handlers.has("context"), false);
	const runArgs = async (args: Record<string, unknown>) => {
		h.provider.setResponses([
			fauxAssistantMessage(fauxToolCall(toolName, args), { stopReason: "toolUse" }),
			fauxAssistantMessage("Fixture finished."),
		]);
		await h.session.prompt("Update the plan");
		return h.session.messages.findLast(m => m.role === "toolResult" && m.toolName === toolName);
	};
	const longTitle = "a".repeat(140);
	const created = await runArgs({ steps: [step(longTitle, "in_progress"), step("Second")] });
	assert.ok(created?.role === "toolResult" && !created.isError);
	assert.equal(created.details.steps[0].title.length, 140);
	const statusUpdate = await runArgs({ updates: [{ index: 1, status: "done" }] });
	assert.ok(statusUpdate?.role === "toolResult" && !statusUpdate.isError);
	assert.deepEqual(statusUpdate.details, { steps: [step(longTitle, "done"), step("Second")] });
	assert.deepEqual(statusUpdate.content, [{ type: "text", text: "Updated: 1/2 done." }]);
	const titleUpdate = await runArgs({ updates: [{ index: 2, title: "Renamed", status: "in_progress" }] });
	assert.ok(titleUpdate?.role === "toolResult" && !titleUpdate.isError);
	assert.deepEqual(titleUpdate.details, { steps: [step(longTitle, "done"), step("Renamed", "in_progress")] });
	for (const [label, args] of Object.entries({
		both: { steps: [step("A")], updates: [{ index: 1, status: "done" }] },
		neither: {},
		emptyUpdates: { updates: [] },
		outOfRange: { updates: [{ index: 3, status: "done" }] },
		noFields: { updates: [{ index: 1 }] },
		zeroIndex: { updates: [{ index: 0, status: "done" }] },
		fractionalIndex: { updates: [{ index: 1.5, status: "done" }] },
		badTitle: { updates: [{ index: 1, title: "a".repeat(141) }] },
		badStatus: { updates: [{ index: 1, status: "other" }] },
	})) {
		const error = await runArgs(args);
		assert.ok(error?.role === "toolResult" && error.isError, label);
	}
});
