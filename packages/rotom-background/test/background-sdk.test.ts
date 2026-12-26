import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import background from "../extensions/background.ts";

// Real Pi AgentSession, real bash, faux model: no network or provider call.

function text(message: any): string {
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).map((part: any) => part.text ?? "").join("");
}

async function fixture(t: any, name: string, exitWaitMinutes = 1) {
	const cwd = mkdtempSync(join(tmpdir(), `rotom-background-${name}-`));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
		compaction: { enabled: false },
		background: { exitWait: exitWaitMinutes },
	} as any);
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
	const provider = fauxProvider({ provider: `background-${name}`, tokensPerSecond: 0 });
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
	let disposed = false;
	// Pi's runtime emits session_shutdown before disposing; dispose() alone does not.
	const dispose = async () => {
		if (disposed) return;
		disposed = true;
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	};
	t.after(dispose);
	const errors: unknown[] = [];
	await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
	const jobMessages = () => session.messages.filter((message: any) => message.role === "custom" && message.customType === "background-job");
	const toolResult = (tool: string) => session.messages.find((message: any) => message.role === "toolResult" && message.toolName === tool) as any;
	return { cwd, session, provider, errors, jobMessages, toolResult, dispose };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// A killed child whose parent is gone can linger as a zombie when PID 1 does not reap (containers).
	try {
		return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z";
	} catch {
		return true;
	}
}

async function until(condition: () => boolean, ms = 5_000) {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

test("the product surface uses job_* names and /jobs, never the retired bg_* names or /bg", async (t) => {
	const h = await fixture(t, "surface");
	const names = h.session.getAllTools().map((tool: any) => tool.name);
	for (const name of ["job_start", "job_status", "job_stop"]) assert.ok(names.includes(name), name);
	for (const name of ["bg_run", "bg_status", "bg_kill"]) assert.equal(names.includes(name), false, name);
	const bash = h.session.getAllTools().find((tool: any) => tool.name === "bash") as any;
	assert.match(bash.promptGuidelines?.join("\n") ?? bash.description, /moves to the background on its own, as if started with job_start/u);
});

test("job_start returns at once, then its exit code and log tail wake the agent", { timeout: 20_000 }, async (t) => {
	const h = await fixture(t, "exit");
	let sawResult = "";
	h.provider.setResponses([
		() => fauxAssistantMessage(fauxToolCall("job_start", { command: "echo first-line; echo last-line; exit 3" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Started; I will wait for the job."),
		(context: any) => {
			sawResult = text(context.messages.at(-1));
			return fauxAssistantMessage("The job failed with exit 3.");
		},
	]);
	await h.session.prompt("Run the fixture job in the background.");
	assert.deepEqual(h.errors, []);
	const started = h.toolResult("job_start");
	assert.match(text(started), /^Started job1; log: .*\. You will be notified when it exits\./u);
	const log = started.details.log as string;
	assert.equal(statSync(log).mode & 0o777, 0o600, "job output is private to the user");
	assert.equal(readFileSync(log, "utf8"), "first-line\nlast-line\n");
	assert.deepEqual({ ...started.details.job, elapsed: undefined }, { id: "job1", state: "running", elapsed: undefined }, "job_start details carry the running lifecycle");
	assert.match(started.details.job.elapsed, /^\d+s$/u);
	assert.equal("exitCode" in started.details.job, false, "a running job has no exit code");
	assert.equal(h.jobMessages().length, 1);
	assert.match(text(h.jobMessages()[0]), /Background job finished: job1 \[exit 3, \d+s\][\s\S]*first-line\nlast-line/u);
	assert.deepEqual({ ...h.jobMessages()[0].details.job, elapsed: undefined }, { id: "job1", state: "exited", exitCode: 3, elapsed: undefined }, "the terminal message carries the exited lifecycle");
	assert.match(h.jobMessages()[0].details.job.elapsed, /^\d+s$/u);
	assert.match(sawResult, /exit 3/u, "the model is woken with the result, not left to poll");
	assert.equal(h.provider.state.callCount, 3);
});

test("bash moves a command that outlives its timeout to the background instead of killing it", { timeout: 20_000 }, async (t) => {
	const h = await fixture(t, "handoff");
	h.provider.setResponses([
		() => fauxAssistantMessage(fauxToolCall("bash", { command: "echo before; sleep 2; echo after", timeout: 1 }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("It moved to the background."),
		() => fauxAssistantMessage("It finished."),
	]);
	await h.session.prompt("Run the slow fixture command.");
	assert.deepEqual(h.errors, []);
	const moved = text(h.toolResult("bash"));
	assert.match(moved, /moved to the background as job1/u);
	assert.match(moved, /check it with job_status, or stop it with job_stop/u);
	assert.match(moved, /^before$/mu);
	assert.doesNotMatch(moved, /^after$/mu);
	const handedOff = h.toolResult("bash");
	assert.equal(handedOff.details.id, "job1");
	assert.equal(typeof handedOff.details.log, "string");
	assert.equal(handedOff.details.job.id, "job1", "auto-background details carry the running lifecycle");
	assert.equal(handedOff.details.job.state, "running");
	assert.match(handedOff.details.job.elapsed, /^\d+s$/u);
	assert.match(text(h.jobMessages()[0]), /job1 \[exit 0[\s\S]*before\nafter/u, "the command ran to completion after the hand-off");
	assert.deepEqual({ ...h.jobMessages()[0].details.job, elapsed: undefined }, { id: "job1", state: "exited", exitCode: 0, elapsed: undefined });
	assert.equal(h.provider.state.callCount, 3);
});

test("job_stop ends the whole process group and records it without waking the agent", { timeout: 20_000 }, async (t) => {
	// A tiny exit wait lets the first print-mode run finish while the job keeps going.
	const h = await fixture(t, "stop", 0.01);
	h.provider.setResponses([
		() => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 30 & echo $! > child.pid; wait" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Started it."),
		() => fauxAssistantMessage(fauxToolCall("job_stop", { id: "job1" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Stopped it."),
	]);
	await h.session.prompt("Start the fixture job.");
	const pidFile = join(h.cwd, "child.pid");
	await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
	const child = Number(readFileSync(pidFile, "utf8"));
	assert.equal(alive(child), true);
	await h.session.prompt("Stop it.");
	assert.deepEqual(h.errors, []);
	await until(() => !alive(child));
	await until(() => h.jobMessages().length === 1);
	assert.match(text(h.jobMessages()[0]), /job1 \[killed/u);
	assert.equal(h.jobMessages()[0].details.job.id, "job1");
	assert.equal(h.jobMessages()[0].details.job.state, "killed");
	assert.equal("exitCode" in h.jobMessages()[0].details.job, false, "a killed job has no proven exit code");
	assert.match(h.jobMessages()[0].details.job.elapsed, /^\d+s$/u);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(h.provider.state.callCount, 4, "a job the agent stopped itself does not start another turn");
});

test("closing the session stops jobs that are still running", { timeout: 20_000 }, async (t) => {
	// A tiny exit wait lets the print-mode run finish while the job is still going.
	const h = await fixture(t, "shutdown", 0.01);
	h.provider.setResponses([
		() => fauxAssistantMessage(fauxToolCall("job_start", { command: "sleep 30 & echo $! > child.pid; wait" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Left it running."),
	]);
	await h.session.prompt("Start a long fixture job.");
	const pidFile = join(h.cwd, "child.pid");
	await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
	const child = Number(readFileSync(pidFile, "utf8"));
	assert.equal(alive(child), true);
	await h.dispose();
	await until(() => !alive(child));
	assert.deepEqual(h.errors, []);
});
