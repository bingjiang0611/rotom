import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import background from "../extensions/background.ts";

function text(message: any): string {
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).map((part: any) => part.text ?? "").join("");
}

async function fixture(t: any, name: string) {
	const cwd = mkdtempSync(join(tmpdir(), `rotom-background-${name}-`));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory({
		retry: { enabled: false },
		compaction: { enabled: false },
		background: { exitWait: 1 },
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
		return true;
	} catch {
		return false;
	}
}

async function until(condition: () => boolean, ms = 15_000) {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

test("wake_on match after the turn ended starts a new turn in a live session", { timeout: 30_000 }, async (t) => {
	const h = await fixture(t, "crossturn");
	let wakeMessage = "";
	h.provider.setResponses([
		() => fauxAssistantMessage(fauxToolCall("job_start", { command: "echo $$ > shell.pid; sleep 2; echo READY; sleep 30", wake_on: "READY" }), { stopReason: "toolUse" }),
		() => fauxAssistantMessage("Started the listener; the turn ends here."),
		(context: any) => {
			wakeMessage = text(context.messages.at(-1));
			return fauxAssistantMessage("Saw READY and handled it.");
		},
	]);
	await h.session.prompt("Start a listener.");
	assert.deepEqual(h.errors, []);
	const pidFile = join(h.cwd, "shell.pid");
	await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	assert.equal(h.provider.state.callCount, 2, "the first turn ended without waiting for the wake_on job");
	assert.equal(alive(pid), true, "the listener outlives the turn");

	await until(() => h.provider.state.callCount === 3, 20_000);
	assert.match(wakeMessage, /job1 output matched \/READY\//u);
	assert.match(wakeMessage, /still running/u);
	assert.equal(h.provider.state.callCount, 3, "one match woke exactly one new turn");
	assert.equal(alive(pid), true, "the listener survived its own wake");
	assert.equal(h.jobMessages().length, 1, "one wake message, not a duplicate exit report");
	assert.deepEqual(h.errors, []);
});
