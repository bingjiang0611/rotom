import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { defaultProductAgentDir } from "../src/product-runtime.ts";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Exercise the actual installed extension with its own Pi. Inspect the very first
// provider request: an accurate footer and a later checkpoint can both mask a late cut.
it.each(["fork", "reopen", "live", "repeat previews"])("verifies the installed request projection on %s", async mode => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "rotom-archive-")));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	await mkdir(agentDir);
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("No network in the archive fixture"); }));
	const product = defaultProductAgentDir();
	const dist = (name: string) => pathToFileURL(join(product, "runtime/pi/node_modules/@earendil-works", name, "dist/index.js")).href;
	const pi = await import(dist("pi-coding-agent")) as typeof import("@earendil-works/pi-coding-agent");
	const ai = await import(dist("pi-ai")) as typeof import("@earendil-works/pi-ai");
	const model = { id: "cm-archive", contextWindow: 10000, maxTokens: 1000 };
	const faux = ai.fauxProvider({ provider: model.id, api: model.id, models: [model] });
	let results = 0;
	let repeat = false, previews = 0;
	const requests: { summary: boolean; estimated: number; original: number; digest: string }[] = [];
	const respond = (ctx: TranscriptContext) => {
		const summary = !ai.getCurrentTools(ctx.messages).length;
		const original = ctx.messages.filter(m => m.role === "toolResult" && ai.contentText(m.content).length === 8192).length;
		const digest = createHash("sha256").update(JSON.stringify(ctx.messages, (key, value) =>
			key === "timestamp" || key === "durationMs" ? undefined : value)).digest("hex");
		requests.push({ summary, original, digest, estimated: ctx.messages.reduce((s, m) => s + pi.estimateTokens(m), 0) });
		if (summary) return ai.fauxAssistantMessage("## Goal\nInspect the local shards.\n## Next Steps\nContinue.");
		if (results === 7) return ai.fauxAssistantMessage("verified");
		const call = ai.fauxToolCall("synthetic", { index: results }, { id: "r" + results++ });
		return ai.fauxAssistantMessage(call, { stopReason: "toolUse" });
	};
	faux.setResponses(Array.from({ length: 18 }, () => respond));
	const ext = join(product, "extensions/third-party/node_modules/sol-pi/src/sol-pi/index.ts");
	await writeFile(join(agentDir, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true, compactionOffload: true }));
	const events: string[] = [];
	async function create(manager: SessionManager) {
		const runtime = await pi.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		runtime.registerNativeProvider(faux.provider);
		const settingsManager = pi.SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 400, reserveTokens: 1000 }, retry: { enabled: false } });
		const loader = new pi.DefaultResourceLoader({
			cwd: dir, agentDir, settingsManager, additionalExtensionPaths: [ext],
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			systemPrompt: "Synthetic lifecycle test assistant.",
			extensionFactories: [{ name: "synthetic", factory(api) {
				api.on("turn_end", (_, context) => {
					if (!repeat) return;
					for (let i = 0; i < 5; i++) {
						context.getContextUsage();
						previews++;
					}
				});
				api.registerTool({ name: "synthetic", label: "Synthetic", description: "Read one fixture.",
					parameters: { type: "object", properties: { index: { type: "integer" } } },
					async execute() { return { content: [{ type: "text", text: "x".repeat(8192) }], details: {} }; },
				});
			} }],
		});
		await loader.reload();
		expect(loader.getExtensions().errors).toEqual([]);
		const { session } = await pi.createAgentSession({ cwd: dir, agentDir, modelRuntime: runtime,
			model: faux.getModel(), tools: ["synthetic", "obs_recall"], thinkingLevel: "off", resourceLoader: loader,
			sessionManager: manager, settingsManager });
		await session.bindExtensions({ mode: "print" });
		session.subscribe(e => { if (e.type === "compaction_end") events.push(e.outcome); });
		return session;
	}
	const source = pi.SessionManager.create(dir, join(dir, "sessions"));
	let session = await create(source);
	try {
		await session.prompt("Inspect all.");
		expect(events).toEqual(["deferred"]);
		expect(session.getContextUsage()!.tokens).toBeLessThan(9000);
		expect(requests.at(-1)!.original).toBeLessThan(7);
		if (mode === "repeat previews") {
			const reference = requests.splice(0);
			session.dispose();
			repeat = true;
			results = 0;
			faux.setResponses(Array.from({ length: 18 }, () => respond));
			session = await create(pi.SessionManager.create(dir, join(dir, "sessions")));
			await session.prompt("Inspect all.");
			expect(previews).toBeGreaterThanOrEqual(35);
			expect(requests).toEqual(reference);
			expect(events).toEqual(["deferred", "deferred"]);
			expect(fetch).not.toHaveBeenCalled();
			return;
		}
		if (mode !== "fork") await rm(join(source.getSessionDir(), "sol-pi", source.getSessionId(), "observation-pack", "objects"),
			{ recursive: true });
		if (mode !== "live") {
			session.dispose();
			const file = source.getSessionFile()!;
			session = await create(mode === "fork" ? pi.SessionManager.forkFrom(file, dir, join(dir, "sessions")) : pi.SessionManager.open(file));
		}
		requests.length = 0;
		const before = session.getContextUsage()!.tokens;
		await session.prompt("Continue.");
		expect(requests[0]?.summary).toBe(true);
		expect(before).toBeGreaterThan(model.contextWindow);
		expect(requests.some(r => !r.summary)).toBe(true);
		expect(requests.every(r => r.estimated < model.contextWindow)).toBe(true);
		expect(events).toEqual(["deferred", "compacted"]);
		expect(session.getLastAssistantText()).toBe("verified");
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		session.dispose();
	}
});
