import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import background from "../extensions/background.ts";

// Real Pi AgentSession and real bash with a faux model, and a stub `herdr` that records its argv: this covers the
// wiring from a started job to the sidebar report, which the unit tests of herdr.ts cannot see.

const PANE = "w9:p9";

function text(message: any): string {
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).map((part: any) => part.text ?? "").join("");
}

async function until(condition: () => boolean, ms = 10_000) {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

/** Each stub call appends its arguments on one line, so a report reads back as a whole argv. */
function stubHerdr(dir: string): string {
	const calls = join(dir, "herdr-calls.log");
	const script = join(dir, "herdr");
	writeFileSync(script, `#!/bin/sh\nprintf '%s\\t' "$@" >> '${calls}'\nprintf '\\n' >> '${calls}'\nexit 0\n`);
	chmodSync(script, 0o755);
	return calls;
}

function calls(path: string): string[][] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("\t").slice(0, -1));
}

test("a started job reports a display-only sidebar label, and the session clears it", { timeout: 30_000 }, async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "rotom-background-herdr-report-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const callsFile = stubHerdr(cwd);
	const before = { HERDR_ENV: process.env.HERDR_ENV, HERDR_PANE_ID: process.env.HERDR_PANE_ID, HERDR_BIN_PATH: process.env.HERDR_BIN_PATH };
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = PANE;
	process.env.HERDR_BIN_PATH = join(cwd, "herdr");
	t.after(() => {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, background: { exitWait: 0.01 } } as any);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [(pi: any) => background(pi)],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const provider = fauxProvider({ provider: "background-herdr-report", tokensPerSecond: 0 });
	const runtime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
	runtime.registerNativeProvider(provider.provider);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		resourceLoader: loader,
		modelRuntime: runtime,
		model: provider.getModel(),
		thinkingLevel: "off",
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager,
	});
	const errors: unknown[] = [];
	await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });

	provider.setResponses([
		() => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 30 & wait" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("It keeps running."),
	]);
	await session.prompt("Start the long fixture job.");
	assert.deepEqual(errors, []);
	const started = session.messages.find((message: any) => message.role === "toolResult" && message.toolName === "job_start") as any;
	assert.match(text(started), /^Started job1;/u, "the fixture job must actually be running");

	await until(() => calls(callsFile).length > 0);
	const report = calls(callsFile)[0];
	assert.deepEqual(report.slice(0, 7), ["pane", "report-metadata", PANE, "--source", "pi-background:herdr", "--agent", "pi"]);
	assert.ok(!report.includes("--applies-to-source"), "a source guard drops the labels on screen-detected panes");
	const labels = report.filter((arg, i) => report[i - 1] === "--state-label");
	assert.equal(labels.length, 4, "idle, done, working and unknown, so a blocked pane keeps its own text");
	for (const label of labels) assert.match(label, /^(?:idle|done|working|unknown)=● 1 job · job1 \d+s$/u);
	assert.ok(report.includes("--ttl-ms"));

	await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
	await until(() => calls(callsFile).some((args) => args.includes("--clear-state-labels")));
	const cleared = calls(callsFile).findLast((args) => args.includes("--clear-state-labels"))!;
	assert.deepEqual(cleared.slice(0, 5), ["pane", "report-metadata", PANE, "--source", "pi-background:herdr"]);
	assert.ok(!cleared.includes("--state-label"));
});