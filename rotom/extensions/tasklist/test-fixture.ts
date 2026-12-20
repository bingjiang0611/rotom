import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, parseArgs, SessionManager, SettingsManager, type ExtensionUIContext, type Theme } from "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/index.js";
import type { Component, TUI } from "../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js";
import { TASKLIST_TOOL as toolName } from "./model.ts";

const path = join(import.meta.dirname, "index.ts");
const theme = { fg: (_: string, value: string) => value } as Theme;

export function testUI() {
	const widgets: Component[] = [];
	let renders = 0;
	let card: Component | undefined;
	const tui = { requestRender() { renders++; }, terminal: { rows: 8 } } as TUI;
	const ui = {
		setWidget(key: string, factory: (tui: TUI, theme: Theme) => Component) { assert.equal(key, "tasklist"); widgets.push(factory(tui, theme)); },
		custom<T>(factory: (tui: TUI, theme: Theme, keybindings: undefined, done: (value: T) => void) => Component) {
			return new Promise<T>(resolve => { card = factory(tui, theme, undefined, value => { card = undefined; resolve(value); }); });
		},
	} as ExtensionUIContext;
	return { widgets, card: () => card, tui, ui, renders: () => renders };
}

export async function fixture(t: TestContext, options: { mode?: "tui" | "print" | "json" | "rpc"; cli?: string[]; restore?: (cwd: string) => SessionManager; extra?: string[] } = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "rotom-tasklist-"));
	const provider = fauxProvider({ provider: "tasklist-fixture", tokensPerSecond: 0 });
	const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(provider.provider);
	const manager = options.restore?.(cwd) ?? SessionManager.create(cwd, cwd);
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
	const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, additionalExtensionPaths: [path, ...options.extra ?? []], noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true });
	await loader.reload();
	const { tools, excludeTools, noTools } = parseArgs(options.cli ?? []);
	const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader: loader, modelRuntime, model: provider.getModel(), thinkingLevel: "off", sessionManager: manager, settingsManager, tools, excludeTools, noTools: noTools ? "all" : undefined });
	t.after(() => { session.dispose(); rmSync(cwd, { recursive: true, force: true }); });
	const errors: unknown[] = [];
	const display = testUI();
	await session.bindExtensions({ mode: options.mode ?? "tui", uiContext: display.ui, onError: error => errors.push(error) });
	assert.deepEqual(extensionsResult.errors, []);
	assert.deepEqual(errors, []);
	const extension = extensionsResult.extensions.find(e => e.path === path)!;
	const run = async (title: string, steps?: unknown, finish = fauxAssistantMessage("Fixture finished.")) => {
		provider.setResponses(steps === undefined ? [finish] : [fauxAssistantMessage(fauxToolCall(toolName, { steps }), { stopReason: "toolUse" }), finish]);
		await session.prompt(title);
		assert.deepEqual(errors, []);
		return session.messages.findLast(m => m.role === "toolResult" && m.toolName === toolName);
	};
	return { ...display, cwd, session, manager, extension, provider, run };
}

export const step = (title: string, status = "pending") => ({ title, status });
export const lines = (component: Component | undefined, width = 52) => component?.render(width).join("\n") ?? "";

export const allSteps = [step("Finished", "done"), step("First active", "in_progress"), step("Second active", "in_progress"), step("Postponed", "skipped"), step("The failure", "failed"), step("Later one"), step("Later two"), step("Later three")];
