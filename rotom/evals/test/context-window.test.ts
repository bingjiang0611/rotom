import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { defaultProductAgentDir } from "../src/product-runtime.ts";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Sweep both sides of the soft keep target. A whole turn crosses it in most
// cases; a legal smaller tail must not cost an extra summary request.
it.each([24576, 32768, 64000])("fits full turns and an intact checkpoint in a %i-token product window", async contextWindow => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "rotom-window-")));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	vi.stubEnv("HOME", dir);
	vi.stubEnv("PI_OFFLINE", "1");
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Offline test"); }));
	const dist = (name: string) => pathToFileURL(join(defaultProductAgentDir(), "runtime/pi/node_modules/@earendil-works", name, "dist/index.js")).href;
	const pi = await import(dist("pi-coding-agent")) as typeof import("@earendil-works/pi-coding-agent");
	const ai = await import(dist("pi-ai")) as typeof import("@earendil-works/pi-ai");
	const provider = "cm-bounded";
	const faux = ai.fauxProvider({ provider, api: provider, models: [{ id: provider, contextWindow, maxTokens: 4096 }] });
	const runtime = await pi.ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	runtime.registerNativeProvider(faux.provider);
	const reserveTokens = 16384;
	for (const keepRecentTokens of [4000, 10000, 12000, 16000, 20000]) {
		for (const chars of [271, 997, 3900, 5095]) {
			for (const goal of [90, 4000, 13900, 15900]) {
				const cfg = { enabled: false, keepRecentTokens, reserveTokens };
				const settingsManager = pi.SettingsManager.inMemory({ compaction: cfg, retry: { enabled: false } });
				const manager = pi.SessionManager.inMemory(dir);
				const loader = new pi.DefaultResourceLoader({
					cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
					noThemes: true, noContextFiles: true, systemPrompt: "Synthetic check.",
				});
				await loader.reload();
				const { session } = await pi.createAgentSession({ cwd: dir, agentDir: dir, modelRuntime: runtime, model: faux.getModel(),
					tools: [], thinkingLevel: "off", resourceLoader: loader, sessionManager: manager, settingsManager });
				try {
					await session.bindExtensions({ mode: "print" });
					const n = Math.ceil(28000 * 4 / chars);
					for (let i = 0; i < n; i++) {
						manager.appendMessage({ role: "user", content: "u" + i + "x".repeat(chars), timestamp: i });
						manager.appendMessage(ai.fauxAssistantMessage("ok"));
					}
					const body = "## Goal\n" + "G".repeat(goal);
					faux.setResponses([ai.fauxAssistantMessage(body), ai.fauxAssistantMessage(body)]);
					const before = faux.state.callCount;
					const result = await session.compact();
					const detail = JSON.stringify({ contextWindow, keepRecentTokens, chars, goal });
					expect(result.estimatedTokensAfter, detail).toBeLessThan(contextWindow - reserveTokens);
					expect(result.summary.includes(body), detail).toBe(true);
					expect(session.messages.some(m => m.role === "user" &&
						typeof m.content === "string" && m.content.startsWith("u" + (n - 1))), detail).toBe(true);
					expect(faux.state.callCount - before, detail).toBe(1);
					expect(settingsManager.getCompactionSettings(faux.getModel())).toEqual(cfg);
				} finally {
					session.dispose();
				}
			}
		}
	}
	expect(fetch).not.toHaveBeenCalled();
}, 60000);
