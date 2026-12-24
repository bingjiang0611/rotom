#!/usr/bin/env node

import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { measureContextFootprint } from "./context-footprint.mjs";
import { DEFERRED_CAPABILITY_GROUPS, DEFERRED_DEFAULT_SURFACE_ENV, DEFERRED_INITIAL_TOOL_NAMES, DEFERRED_TOOL_SEARCH_NAME, RESIDENT_BROWSER_TOOL_NAMES, deferredToolsEnabled } from "../extensions/third-party/deferred-tools/register.ts";
import { PRODUCT_SUBAGENT_ALLOWED_ACTIONS, PRODUCT_SUBAGENT_BLOCKED_FIELDS } from "../../packages/rotom-subagents/src/extension/ephemeral-surface.ts";
import { PRODUCT_SUBAGENT_ALLOWED_COMMANDS } from "../extensions/third-party/subagent/policy.ts";
import { RESOURCE_DESCRIPTORS_V1 } from "./product-config.mjs";
import { verifyPiRuntime } from "./verify-pi-runtime.mjs";
import { assertInactiveGoalSurface } from "./smoke-goal-surface.mjs";
import { assertBackgroundSurface, backgroundToolNames } from "./smoke-background-surface.mjs";
import { assertQoderSurface } from "./smoke-qoder-surface.mjs";
import { TASKLIST_TOOL, tasklistEnabled } from "../extensions/tasklist/model.ts";

const [piExecutable, agentDirInput] = process.argv.slice(2);
if (!piExecutable || !agentDirInput) {
	throw new Error("用法：smoke-runtime.mjs <pi-executable> <agent-dir>");
}

const agentDir = resolve(agentDirInput);
const goalToolNames = ["goal_complete", "goal_blocked", "goal_wait", "goal_continue"];
const SOL_PI_SESSION_TOOL_NAMES = ["obs_recall"];
const SUBAGENT_SESSION_TOOL_NAMES = ["subagent_supervisor"];
const contextLayerTools = process.env.ROTOM_CONTEXT_LAYERS === "0" ? [] : ["context_recall"];
const backgroundTools = backgroundToolNames();
const deferredToolsActive = deferredToolsEnabled(process.env);
process.env[DEFERRED_DEFAULT_SURFACE_ENV] = "1";
// Bind the real SDK in print by default, or TUI mode for the interactive declaration footprint.
// Unattended report_friction registration is verified separately in observability/friction.test.ts.
const mode = process.env.ROTOM_SMOKE_MODE === "tui" ? "tui" : "print";
if (process.env.ROTOM_FRICTION_TOOL === undefined) process.env.ROTOM_FRICTION_TOOL = "0";
const declarations = RESOURCE_DESCRIPTORS_V1.map((resource) => `${resource.kind}:${resolve(agentDir, resource.path)}`);
const verified = await verifyPiRuntime({ executable: piExecutable, agentDir, resourceDeclarations: declarations });
const pi = await import(pathToFileURL(verified.publicEntry).href);

async function findPiAiEntry(packageRoot) {
	let directory = packageRoot;
	for (;;) {
		const candidate = resolve(directory, "node_modules/@earendil-works/pi-ai/dist/index.js");
		if (await access(candidate).then(() => true, () => false)) return candidate;
		const parent = dirname(directory);
		if (parent === directory) throw new Error(`无法从 Pi package 解析 @earendil-works/pi-ai：${packageRoot}`);
		directory = parent;
	}
}

const businessCwd = await mkdtemp(resolve(tmpdir(), "rotom-l2-business-"));
const isolatedAgentDir = await mkdtemp(resolve(tmpdir(), "rotom-l2-config-"));
const sessionsDir = await mkdtemp(resolve(tmpdir(), "rotom-l2-sessions-"));

try {
	const nativeSkillDir = resolve(isolatedAgentDir, "skills", "native-discovery-smoke");
	await mkdir(nativeSkillDir, { recursive: true });
	await writeFile(resolve(nativeSkillDir, "SKILL.md"), "---\nname: native-discovery-smoke\ndescription: Proves Pi native skill directory discovery.\n---\n\nNative skill discovery smoke.\n", { mode: 0o600 });
	const nativeExtension = resolve(isolatedAgentDir, "extensions", "native-discovery-smoke.js");
	await mkdir(dirname(nativeExtension), { recursive: true });
	await writeFile(nativeExtension, `export default function (pi) {\n\tpi.registerCommand("native-extension-smoke", { description: "Proves Pi native extension discovery", handler: async () => {} });\n}\n`, { mode: 0o600 });
	const settingsManager = pi.SettingsManager.create(businessCwd, isolatedAgentDir, { projectTrusted: false });
	const extensions = RESOURCE_DESCRIPTORS_V1
		.filter((resource) => resource.kind === "extension")
		.map((resource) => resolve(agentDir, resource.loadPath ?? resource.path));
	const skills = RESOURCE_DESCRIPTORS_V1.filter((resource) => resource.kind === "skill").map((resource) => resolve(agentDir, resource.path));
	const prompts = RESOURCE_DESCRIPTORS_V1.filter((resource) => resource.kind === "prompt").map((resource) => resolve(agentDir, resource.path));
	const loader = new pi.DefaultResourceLoader({
		cwd: businessCwd,
		agentDir: isolatedAgentDir,
		settingsManager,
		additionalExtensionPaths: extensions,
		additionalSkillPaths: skills,
		additionalPromptTemplatePaths: prompts,
		noExtensions: false,
		noSkills: false,
		noPromptTemplates: false,
		noThemes: true,
		noContextFiles: true,
	});
	assert.notEqual(resolve(process.cwd()), resolve(businessCwd), "smoke 必须保持 ambient cwd 与 authoritative business cwd 不同");
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	assert.deepEqual(loaded.extensions.map((extension) => resolve(extension.path)), [...extensions, nativeExtension]);
	assert.equal(loaded.extensions.length, 8);
	assert.equal(loaded.extensions.find((extension) => resolve(extension.path) === nativeExtension)?.commands.has("native-extension-smoke"), true, "Pi agentDir extensions 必须无需产品声明即可发现");
	assert.deepEqual(skills, [resolve(agentDir, "skills/pi-subagents")], "产品只加载自有精简版 Subagent skill");
	assert.equal(loader.getSkills().skills.filter((skill) => skill.name === "pi-subagents").length, 1, "不得同时加载上游完整指南");
	assert.equal(loader.getSkills().diagnostics.filter((diagnostic) => diagnostic.level === "error").length, 0);
	const loadedSkillPaths = loader.getSkills().skills.map((skill) => resolve(skill.filePath ?? skill.path));
	for (const bundledSkill of skills.map((path) => resolve(path, "SKILL.md"))) assert.equal(loadedSkillPaths.includes(bundledSkill), true);
	assert.equal(loadedSkillPaths.includes(resolve(nativeSkillDir, "SKILL.md")), true, "native agentDir skill 必须无需注册即可发现");
	assert.equal(prompts.length, 0, "产品不再声明 bundled prompt templates");
	assert.deepEqual(loader.getPrompts().prompts, [], "加载第三方扩展不得隐式恢复已移除的模板命令");
	// browser_inspect is the one reviewed exception: its read operations are
	// serialized per tab by the relay instead of per session, so two tabs of one
	// agent can be inspected at the same time. Every other product tool, including
	// browser_execute and browser_interact, stays sequential.
	for (const extension of loaded.extensions.filter((candidate) => !candidate.path.endsWith("/third-party"))) {
		for (const { definition } of extension.tools.values()) {
			const expectedMode = definition.name === "browser_inspect" ? "parallel" : "sequential";
			assert.equal(definition.executionMode, expectedMode, `${definition.name} 必须是 ${expectedMode}`);
		}
	}
	const piAiEntry = await findPiAiEntry(verified.packageRoot);
	const { fauxProvider, fauxToolCall, fauxAssistantMessage } = await import(pathToFileURL(piAiEntry).href);
	const faux = fauxProvider({ provider: "runtime-smoke-faux", models: [{ id: "runtime-smoke", contextWindow: 12_000, maxTokens: 1_024 }] });
	const modelRuntime = await pi.ModelRuntime.create({ authPath: resolve(isolatedAgentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	const session = pi.SessionManager.create(businessCwd, sessionsDir);
	const extensionToolNames = loaded.extensions.flatMap((extension) => [...extension.tools.keys()]);
	const created = await pi.createAgentSession({
		cwd: businessCwd,
		agentDir: isolatedAgentDir,
		modelRuntime,
		model: faux.getModel(),
		thinkingLevel: "off",
		resourceLoader: loader,
		sessionManager: session,
		settingsManager,
		sessionStartEvent: { type: "session_start", reason: "startup" },
	});
	const lifecycleErrors = [];
	await created.session.bindExtensions({ mode, onError: (error) => lifecycleErrors.push(error) });
	assert.deepEqual(lifecycleErrors, []);
	assert.deepEqual(created.extensionsResult.errors, []);
	const realToolInfos = created.session.getAllTools();
	for (const tool of realToolInfos) assert.equal(Object.hasOwn(tool, "executionMode"), false, `public ToolInfo 不得伪造 executionMode：${tool.name}`);
	const observability = created.extensionsResult.extensions.find((extension) => extension.path.endsWith("/observability"));
	const browser = created.extensionsResult.extensions.find((extension) => extension.path === resolve(agentDir, "extensions/browser/index.ts"));
	const codingPolicy = created.extensionsResult.extensions.find((extension) => extension.path === resolve(agentDir, "extensions/coding-policy/index.ts"));
	const thirdParty = created.extensionsResult.extensions.find((extension) => extension.path.endsWith("/third-party"));
	const qoder = created.extensionsResult.extensions.find((extension) => extension.path === resolve(agentDir, "extensions/qoder/index.ts"));
	assertQoderSurface({ assert, modelRuntime, qoder, session: created.session });
	assert.equal(observability?.commands.has("trace"), true, "observability 必须提供不进入模型上下文的 /trace 命令");
	const frictionEnabled = process.env.ROTOM_FRICTION_TOOL === "1" && process.env.ROTOM_OBSERVABILITY !== "0";
	assert.equal(observability?.tools.size, frictionEnabled ? 1 : 0, "observability 在交互默认面不得增加模型 tool schema");
	for (const tool of ["find_roots", "observe_ui", "act_ui", "subagent", "goal_complete", "goal_blocked", "goal_wait", "goal_continue"]) assert.equal(thirdParty?.tools.has(tool), true);
	// Without a SoL-Pi config file rotom enables Action Fusion and Observation Pack.
	for (const tool of ["edit", "write", ...SOL_PI_SESSION_TOOL_NAMES]) assert.equal(thirdParty?.tools.has(tool), true, `SoL-Pi 默认必须注册 ${tool}`);
	assert.equal(thirdParty?.commands.has("context"), true, "pi-context-view 必须提供 /context 命令");
	const loadTimeDeferredTools = DEFERRED_CAPABILITY_GROUPS
		.flatMap((group) => [...group.toolNames])
		.filter((name) => !SUBAGENT_SESSION_TOOL_NAMES.includes(name));
	assert.deepEqual(new Set(extensionToolNames), new Set([
		...RESIDENT_BROWSER_TOOL_NAMES, "ask_user_question", "codemode", ...loadTimeDeferredTools,
		...goalToolNames, ...contextLayerTools, ...backgroundTools, ...(deferredToolsActive ? [DEFERRED_TOOL_SEARCH_NAME] : []),
	]), "公开工具面必须精确匹配保留的能力，不得加载未声明的业务平台工具");
	assert.equal(thirdParty?.tools.has(DEFERRED_TOOL_SEARCH_NAME), deferredToolsActive, "deferred loader 默认注册且必须可显式关闭");
	for (const command of ["computer-use", "goal", ...PRODUCT_SUBAGENT_ALLOWED_COMMANDS]) assert.equal(thirdParty?.commands.has(command), true);
	for (const command of ["mcp", "bg", "lsp"]) assert.equal(loaded.extensions.some((extension) => extension.commands.has(command)), false, `removed command /${command} must not be registered by any product extension`);
	for (const command of ["subagents", "run", "subagents-fleet", "subagents-refine", "subagents-watchdog", "prompt-workflow"]) assert.equal(thirdParty?.commands.has(command), false);
	assert.equal(thirdParty?.shortcuts.has("ctrl+alt+f"), false);
	assert.equal(browser?.commands.has("browser"), true, "内置 browser 扩展必须提供用户显式触发的 /browser 命令");
	assert.equal(browser?.tools.get("browser_inspect")?.definition.executionMode, "parallel", "只读 inspect 与另一个 tab 的操作可以并发，写操作仍 sequential");
	assert.equal(browser?.tools.get("browser_interact")?.definition.executionMode, "sequential");
	assert.equal(browser?.tools.get("browser_execute")?.definition.executionMode, "sequential");
	assert.ok(browser?.tools.get("browser_interact")?.definition.parameters.properties.action.enum.includes("keypress"));
	const keyEnum = browser?.tools.get("browser_interact")?.definition.parameters.properties.key.enum ?? [];
	assert.equal(keyEnum.length, 62, "keypress 白名单固定为 62 个键");
	for (const key of ["Enter", "Tab", "Escape", "ArrowDown", "Backspace", "F12", "a", "0", " "]) assert.equal(keyEnum.includes(key), true, key);
	for (const key of ["F13", "A", "Return", "Meta+Enter"]) assert.equal(keyEnum.includes(key), false, key);
	assert.deepEqual(browser?.tools.get("browser_interact")?.definition.parameters.properties.modifiers.items.enum, ["Shift", "Control", "Alt", "Meta"]);
	assert.equal(codingPolicy?.handlers.get("before_agent_start")?.length, 1, "coding policy 必须通过真实 loader 按编码工具激活");
	for (const event of ["session_start", "session_tree", "session_before_tree", "session_before_switch", "session_before_fork", "session_shutdown"]) assert.equal(browser?.handlers.get(event)?.length, 1);
	assert.equal(thirdParty?.tools.get("ask_user_question")?.definition.executionMode, "sequential");
	const subagentDefinition = thirdParty?.tools.get("subagent")?.definition;
	assert.deepEqual(subagentDefinition?.parameters?.properties?.action?.enum, [...PRODUCT_SUBAGENT_ALLOWED_ACTIONS]);
	for (const field of PRODUCT_SUBAGENT_BLOCKED_FIELDS) assert.equal(subagentDefinition?.parameters?.properties?.[field], undefined);
	const tasklistActive = mode === "tui" && tasklistEnabled();
	const tasklistTools = tasklistActive ? [TASKLIST_TOOL] : [];
	assert.equal(realToolInfos.find(tool => tool.name === TASKLIST_TOOL)?.exposure, tasklistActive ? "model-only" : undefined);
	const activeTools = created.session.getActiveToolNames();
	// The raw measurement stays unchanged. Only the deterministic gate removes
	// the checkout-dependent documentation path in Codemode's declaration.
	const codemodeSchema = JSON.stringify(realToolInfos.find(tool => tool.name === "codemode"));
	const docsPath = JSON.stringify(resolve(verified.packageRoot, "docs/codemode.md")).slice(1, -1);
	assert.equal(codemodeSchema.split(docsPath).length, 2, "Codemode must declare its documentation path exactly once");
	const toolSchemaPathOverheadBytes = Buffer.byteLength(docsPath) - Buffer.byteLength("<pi-docs>/codemode.md");
	const contextFootprint = measureContextFootprint({
		systemPrompt: created.session.systemPrompt,
		allTools: realToolInfos,
		activeToolNames: activeTools,
		contextFiles: loader.getAgentsFiles().agentsFiles,
		skills: loader.getSkills().skills,
	});
	if (deferredToolsActive) {
		assert.deepEqual(new Set(activeTools), new Set([...DEFERRED_INITIAL_TOOL_NAMES, ...SOL_PI_SESSION_TOOL_NAMES, ...contextLayerTools, ...backgroundTools, ...tasklistTools, DEFERRED_TOOL_SEARCH_NAME]), "默认初始工具面必须保留 core + Ask + Browser relay + Recall + Background + loader");
		for (const tool of RESIDENT_BROWSER_TOOL_NAMES) assert.equal(activeTools.includes(tool), true, `默认必须预加载 ${tool}`);
		for (const tool of DEFERRED_CAPABILITY_GROUPS.flatMap((group) => [...group.toolNames])) assert.equal(activeTools.includes(tool), false, `默认不得预加载 ${tool}`);
		for (const tool of goalToolNames) assert.equal(activeTools.includes(tool), false, `未激活 Goal 时不得预加载 ${tool}`);
	} else {
		assert.deepEqual(new Set(activeTools), new Set([
			...DEFERRED_INITIAL_TOOL_NAMES, ...SOL_PI_SESSION_TOOL_NAMES, ...contextLayerTools, ...backgroundTools, ...tasklistTools,
			...DEFERRED_CAPABILITY_GROUPS.flatMap((group) => [...group.toolNames]),
		]), "full opt-out 必须保留全部 deferred capability groups 且不注册 loader，Goal 仍按 /goal 激活");
		for (const tool of goalToolNames) assert.equal(activeTools.includes(tool), false, `未激活 Goal 时不得预加载 ${tool}`);
	}
	// Exercise the real worker and nested tool dispatch without a provider request.
	assert.ok(activeTools.includes("codemode"));
	for (const name of [...goalToolNames, ...contextLayerTools, "ask_user_question", ...RESIDENT_BROWSER_TOOL_NAMES, ...(deferredToolsActive ? [DEFERRED_TOOL_SEARCH_NAME] : [])]) {
		assert.equal(realToolInfos.find(tool => tool.name === name)?.exposure, "model-only");
	}
	const backgroundEnabled = assertBackgroundSurface({ assert, thirdParty, toolInfos: realToolInfos });
	await writeFile(resolve(businessCwd, "codemode-fixture.txt"), "codemode-without-mcp");
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code: 'const result = await tools.read({ path: "codemode-fixture.txt" }); text(result); text("goal_continue" in tools); text("browser_interact" in tools);' })], { stopReason: "toolUse" }),
		fauxAssistantMessage("fixture done"),
	]);
	await created.session.prompt("Run the offline codemode fixture.");
	const scriptResult = created.session.messages.findLast(message => message.role === "toolResult" && message.toolName === "codemode");
	assert.ok(scriptResult && !scriptResult.isError, JSON.stringify(scriptResult));
	const scriptText = scriptResult.content.filter(block => block.type === "text").map(block => block.text).join("\n");
	assert.match(scriptText, /codemode-without-mcp/);
	assert.equal((scriptText.match(/false/g) ?? []).length, 2);
	const restricted = await pi.createAgentSession({ cwd: businessCwd, agentDir: isolatedAgentDir, modelRuntime, model: faux.getModel(), tools: ["read"], resourceLoader: loader, sessionManager: pi.SessionManager.inMemory(businessCwd), settingsManager });
	assert.deepEqual(restricted.session.getActiveToolNames(), ["read"], "explicit selection must not gain product tools");
	restricted.session.dispose();
	const shutdownContext = {
		cwd: businessCwd,
		sessionManager: session,
		hasUI: false,
		mode: "print",
		signal: undefined,
		isProjectTrusted: () => false,
		ui: { notify() {}, setStatus() {}, theme: { fg: (_color, value) => value } },
	};
	await assertInactiveGoalSurface({
		assert,
		goalNames: goalToolNames,
		activeNames: activeTools,
		thirdParty,
		manager: session,
		agentSession: created.session,
		context: shutdownContext,
	});
	for (const handler of observability?.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, shutdownContext);
	await browser.handlers.get("session_shutdown")[0]({ type: "session_shutdown", reason: "quit" }, shutdownContext);
	for (const handler of thirdParty.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, shutdownContext);
	created.session.dispose();
	process.stdout.write(JSON.stringify({
		package: "@earendil-works/pi-coding-agent",
		version: verified.version,
		cwd: businessCwd,
		extensions: loaded.extensions.length,
		skills: loader.getSkills().skills.length,
		bundledSkills: skills.length,
		promptTemplates: loader.getPrompts().prompts.length,
		nativeDiscoveredSkills: loader.getSkills().skills.length - skills.length,
		skillsCommandRegistered: false,
		registeredTools: loaded.extensions.flatMap((extension) => [...extension.tools.keys()]),
		activeTools,
		contextFootprint,
		toolSchemaPathOverheadBytes,
		fauxProviderCalls: faux.state.callCount,
		publicToolInfoOmitsExecutionMode: true,
		realCreateAgentSessionBound: true,
		lifecycleErrors: lifecycleErrors.length,
		execution: "native-host",
		thirdPartyRuntimeHandlersLoaded: true,
		deferredToolsEnabled: deferredToolsActive,
		contextLayersEnabled: process.env.ROTOM_CONTEXT_LAYERS !== "0",
		mode,
		tasklistEnabled: tasklistEnabled(),
		backgroundEnabled,
		subagentExecutionScope: process.env.PI_SUBAGENTS_EXECUTION_SCOPE === "owned-process-groups-v2" ? "owned-process-groups-v2" : "unscoped",
		browserHandlersLoaded: true,
		observabilityHandlersLoaded: true,
	}) + "\n");
} finally {
	await Promise.all([
		rm(businessCwd, { recursive: true, force: true }),
		rm(isolatedAgentDir, { recursive: true, force: true }),
		rm(sessionsDir, { recursive: true, force: true }),
	]);
}
