import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ASK_CONTINUATION_GUIDELINE } from "./ask/continuation.ts";
import { COMPUTER_USE_EFFECT_EVIDENCE_GUIDELINE, COMPUTER_USE_FOCUS_SCOPE_GUIDELINE, COMPUTER_USE_STALE_RECOVERY_GUIDELINE } from "../../../packages/rotom-computer-use/src/recovery.ts";
import { constrainSubagentParameters, prepareProductSubagentArguments, PRODUCT_SUBAGENT_ALLOWED_ACTIONS, PRODUCT_SUBAGENT_BLOCKED_FIELDS, PRODUCT_SUBAGENT_DESCRIPTION, PRODUCT_SUBAGENT_POLICY_GUIDELINE } from "../../../packages/rotom-subagents/src/extension/ephemeral-surface.ts";
import { PRODUCT_SUBAGENT_ALLOWED_COMMANDS } from "./subagent/policy.ts";

function findPiDist(): string {
	const candidates = [process.env.ROTOM_VERIFIED_PI_EXECUTABLE, process.env.ROTOM_PI];
	for (const directory of (process.env.PATH ?? "").split(":")) candidates.push(join(directory, "pi"));
	for (const candidate of candidates) {
		if (!candidate || !existsSync(candidate)) continue;
		let directory = dirname(realpathSync(candidate));
		for (;;) {
			if (existsSync(join(directory, "core/extensions/loader.js"))) return directory;
			const parent = dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	}
	throw new Error("测试环境无法从 ROTOM_PI 或 PATH 中解析 Pi dist");
}

test("owned components define native contracts without product interception", async () => {
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const native = await loadExtensions([
		join(import.meta.dirname, "node_modules/@injaneity/pi-computer-use/extensions/computer-use.ts"),
		join(import.meta.dirname, "node_modules/pi-subagents/index.ts"),
	], process.cwd());
	assert.deepEqual(native.errors, []);
	const act = native.extensions[0].tools.get("act_ui").definition;
	assert.ok(act.promptGuidelines.includes(COMPUTER_USE_FOCUS_SCOPE_GUIDELINE));
	assert.ok(act.promptGuidelines.includes(COMPUTER_USE_EFFECT_EVIDENCE_GUIDELINE));
	for (const action of act.parameters.properties.actions.items.anyOf.filter((action: any) => ["typeText", "keypress"].includes(action.properties.action.const))) {
		assert.match(action.properties.ref.description, /same-batch ref-bound editable focus/u);
	}
	const standalone = native.extensions[1].tools.get("subagent").definition;
	assert.ok(standalone.parameters.properties.mission, "standalone surface remains broad unless explicitly selected");
	assert.notEqual(standalone.description, PRODUCT_SUBAGENT_DESCRIPTION);
});

test("background summaries respect Goal's explicit token budget", async () => {
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const product = await loadExtensions([import.meta.dirname], process.cwd());
	assert.deepEqual(product.errors, []);
	const [admit] = product.extensions[0].handlers.get("session_compaction_precompute");
	const active = {
		id: "goal-1", text: "Run a test", status: "active", startedAt: 1, updatedAt: 1, iteration: 1,
		tokensUsed: 90, timeUsedSeconds: 5, baselineTokens: 0,
	};
	const allows = (goal: unknown) => admit({
		sessionManager: { getBranch: () => [{ type: "custom", customType: "goal-state", data: { goal } }] },
	});
	assert.equal(allows(null), true);
	assert.equal(allows(active), true);
	assert.equal(allows({ ...active, tokenBudget: 100 }), false);
	assert.equal(allows({ ...active, status: "budget_limited", tokenBudget: 100 }), false);
});

test("product wrappers preserve owned tool contracts, with only the Relay composition exception", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "rotom-native-contracts-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const fixture = join(workspace, "native.ts");
	const modulePath = (relative: string) => JSON.stringify(join(import.meta.dirname, "node_modules", relative));
	writeFileSync(fixture, `
		import computerUse from ${modulePath("@injaneity/pi-computer-use/extensions/computer-use.ts")};
		import subagents from ${modulePath("pi-subagents/index.ts")};
		import goal from ${modulePath("@narumitw/pi-goal/src/index.ts")};
		export default function(pi) { computerUse(pi); subagents(pi, { surface: "ephemeral" }); goal(pi); }
	`);
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const native = await loadExtensions([fixture], workspace);
	const product = await loadExtensions([import.meta.dirname], workspace);
	assert.deepEqual(native.errors, []);
	assert.deepEqual(product.errors, []);
	for (const name of ["act_ui", "subagent", "goal_continue"]) assert.ok(native.extensions[0].tools.has(name), `native component missing: ${name}`);
	for (const [name, tool] of native.extensions[0].tools) {
		const actual = product.extensions[0].tools.get(name)?.definition;
		assert.ok(actual, `owned tool missing: ${name}`);
		assert.deepEqual(JSON.parse(JSON.stringify(actual.parameters)), JSON.parse(JSON.stringify(tool.definition.parameters)), `${name}: schema/action drift`);
		if (name !== "launch_browser") {
			assert.equal(actual.description, tool.definition.description, `${name}: description drift`);
			assert.deepEqual(actual.promptGuidelines, tool.definition.promptGuidelines, `${name}: guideline drift`);
		} else {
			assert.match(actual.description, /Chrome Relay is unavailable/u);
		}
	}
});

test("product registration uses native deferred defaults only with the launcher handshake", async () => {
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const savedDefault = process.env.ROTOM_DEFERRED_DEFAULT_SURFACE;
	const savedEnabled = process.env.ROTOM_DEFERRED_TOOLS;
	try {
		for (const [handshake, enabled, deferred] of [["1", "1", true], ["0", "1", false], ["1", "0", false]] as const) {
			process.env.ROTOM_DEFERRED_DEFAULT_SURFACE = handshake;
			process.env.ROTOM_DEFERRED_TOOLS = enabled;
			const loaded = await loadExtensions([import.meta.dirname], process.cwd());
			assert.deepEqual(loaded.errors, []);
			for (const name of ["subagent", "subagent_wait", "find_roots", "observe_ui", "search_ui", "expand_ui", "inspect_ui", "act_ui", "read_text", "wait_for", "launch_browser", "navigate_browser", "evaluate_browser", "manage_app", "cu_session"]) {
				assert.equal(loaded.extensions[0].tools.get(name)?.definition.defaultActive === false, deferred, name);
			}
			assert.equal(loaded.extensions[0].tools.get("codemode")?.definition.defaultActive, true);
			if (enabled === "1") assert.equal(loaded.extensions[0].tools.get("search_tools")?.definition.exposure, "model-only");
		}
	} finally {
		if (savedDefault === undefined) delete process.env.ROTOM_DEFERRED_DEFAULT_SURFACE;
		else process.env.ROTOM_DEFERRED_DEFAULT_SURFACE = savedDefault;
		if (savedEnabled === undefined) delete process.env.ROTOM_DEFERRED_TOOLS;
		else process.env.ROTOM_DEFERRED_TOOLS = savedEnabled;
	}
});

test("真实 Pi loader 注册保留的第三方运行时并排除 MCP、Background/Fusion 与 LSP", async () => {
	const piDist = findPiDist();
	const { loadExtensions } = await import(pathToFileURL(join(piDist, "core/extensions/loader.js")).href);
	const loaded = await loadExtensions([import.meta.dirname], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const tools = [...loaded.extensions[0].tools.keys()];
	assert.equal(loaded.extensions[0].tools.get("codemode")?.definition.defaultActive, true);
	for (const name of ["goal_continue", "goal_complete", "goal_wait", "goal_blocked", "ask_user_question", "subagent", "act_ui", "search_tools"]) {
		assert.equal(loaded.extensions[0].tools.get(name)?.definition.exposure, "model-only", `${name} must not run inside codemode`);
	}
	for (const tool of ["find_roots", "observe_ui", "search_ui", "expand_ui", "inspect_ui", "act_ui", "read_text", "wait_for", "launch_browser", "navigate_browser", "evaluate_browser", "subagent", "goal_complete", "goal_blocked", "goal_wait", "goal_continue", "ask_user_question"]) {
		assert.ok(tools.includes(tool), `missing third-party tool ${tool}`);
	}
	for (const tool of ["mcp", "mcpScript", "bg_delegate", "bg_result", "bg_run", "bg_run_pi_attested", "bg_status", "bg_logs", "bg_kill", "fusion_reason", "fusion_investigate", "fusion_research", "fusion_validate", "lsp_diagnostics", "lsp_hover", "lsp_definition", "lsp_references", "lsp_document_symbols", "lsp_workspace_symbols", "lsp_more"]) assert.equal(tools.includes(tool), false, `removed tool ${tool} must not be registered`);
	for (const command of ["computer-use", "goal", ...PRODUCT_SUBAGENT_ALLOWED_COMMANDS]) assert.ok(loaded.extensions[0].commands.has(command), `missing /${command}`);
	for (const command of ["mcp", "bg", "lsp"]) assert.equal(loaded.extensions[0].commands.has(command), false, `removed command /${command} must not be registered`);
	for (const command of ["subagents", "run", "subagents-fleet", "prompt-workflow", "subagents-refine", "subagents-watchdog", "subagents-profiles", "subagents-load-profile", "subagents-refresh-provider-models", "subagents-generate-profiles", "subagents-check-profile", "subagents-inspect-rpc"]) {
		assert.equal(loaded.extensions[0].commands.has(command), false, `blocked command /${command} must not be registered`);
	}
	assert.equal(loaded.extensions[0].shortcuts.has("ctrl+alt+f"), false, "fleet shortcut must not bypass the blocked /subagents-fleet command");
	const stopNotices: string[] = [];
	let stopSelectorOpened = false;
	await loaded.extensions[0].commands.get("subagents-stop")?.handler("", {
		hasUI: true,
		ui: { notify(message: string) { stopNotices.push(message); }, custom() { stopSelectorOpened = true; throw new Error("selector must not open"); } },
	} as any);
	assert.equal(stopSelectorOpened, false);
	assert.match(stopNotices.at(-1) ?? "", /explicit current-session run id/u);
	assert.equal(loaded.extensions[0].tools.get("ask_user_question")?.definition.executionMode, "sequential");
	const launch = loaded.extensions[0].tools.get("launch_browser")?.definition;
	assert.match(launch?.description ?? "", /Fallback only.*Relay.*without existing Chrome login/u);
	assert.match(launch?.promptGuidelines?.join("\n") ?? "", /browser_inspect\/browser_interact first.*pre-dispatch Relay-unavailable.*no existing Chrome cookies\/login.*Never replay writes.*fresh CDP stateId/u);
	const actUi = loaded.extensions[0].tools.get("act_ui")?.definition;
	assert.ok(actUi?.promptGuidelines?.includes(COMPUTER_USE_STALE_RECOVERY_GUIDELINE), "stale UI state 后必须先重新 observe，不能连续复用旧 ref");
	assert.equal(actUi?.promptGuidelines?.some((line: string) => line.startsWith("After clicking an editable region")), false, "replace the ambiguous upstream shortcut, do not stack competing rules");
	const actions = (actUi?.parameters as any).properties.actions.items.anyOf;
	for (const name of ["typeText", "keypress"]) {
		const action = actions.find((candidate: any) => candidate.properties.action.const === name);
		assert.match(action.properties.ref.description, /same-batch ref-bound editable focus/u);
		assert.equal(action.required.includes("ref"), false, "description-only: focused input remains optional");
	}
	assert.ok(actUi?.promptGuidelines?.includes(COMPUTER_USE_FOCUS_SCOPE_GUIDELINE));
	const ask = loaded.extensions[0].tools.get("ask_user_question")?.definition;
	assert.ok(ask?.promptGuidelines?.includes(ASK_CONTINUATION_GUIDELINE), "ask answer 后必须在同一 agent run 继续执行，不能只回复承诺");
	assert.equal((ask?.parameters as any)?.properties?.questions?.items?.properties?.options?.items?.properties?.continueExecution?.type, "boolean", "每个选项必须显式声明是否需要后续工具执行，不能靠答案文本猜测");
	const subagent = loaded.extensions[0].tools.get("subagent")?.definition;
	assert.ok(subagent);
	assert.deepEqual((subagent.parameters as any)?.properties?.action?.enum, [...PRODUCT_SUBAGENT_ALLOWED_ACTIONS]);
	for (const field of PRODUCT_SUBAGENT_BLOCKED_FIELDS) assert.equal((subagent.parameters as any)?.properties?.[field], undefined, `blocked subagent field ${field} must not remain model-visible`);
	assert.ok(subagent.promptGuidelines?.includes(PRODUCT_SUBAGENT_POLICY_GUIDELINE));
	assert.match(subagent.promptSnippet ?? "", /one task with agent\/task and async:true/u);
	for (const field of ["agent", "task", "async", "context", "cwd", "output", "workflowScript"]) assert.ok((subagent.parameters as any).properties[field], `delegation field ${field} must remain model-visible`);
	assert.equal(subagent.description, PRODUCT_SUBAGENT_DESCRIPTION);
	assert.match(PRODUCT_SUBAGENT_POLICY_GUIDELINE, /steer its live child or resume its latest run with a compact handoff/u, "同一 lane 必须复用 worker，而不是重复 fork 全量历史");
	assert.throws(
		() => subagent.execute("blocked-refine", { action: "refine" } as any, undefined, undefined, { cwd: process.cwd() } as any),
		/outside the dev-agent product boundary/u,
	);
	const guide = await subagent.execute("allowed-guide", { action: "guide" } as any, undefined, undefined, {
		cwd: process.cwd(),
		hasUI: false,
		sessionManager: { getSessionFile: () => null, getSessionId: () => "policy-test" },
	} as any);
	assert.notEqual(guide.isError, true, "一个允许 action 必须通过真实 package 执行路径");
	const workflowRoot = mkdtempSync(join(tmpdir(), "pi-subagent-ephemeral-policy-"));
	try {
		const workflow = await subagent.execute("ephemeral-workflow", { workflowScript: "return [];", async: false } as any, new AbortController().signal, undefined, {
			cwd: workflowRoot,
			hasUI: false,
			mode: "print",
			sessionManager: { getSessionFile: () => null, getSessionId: () => "ephemeral-policy", getLeafEntry: () => undefined },
			ui: { notify() {}, setStatus() {}, setWidget() {}, theme: { fg: (_color: string, value: string) => value } },
		} as any);
		assert.notEqual(workflow.isError, true, "actionless workflow 必须通过真实 package 执行路径");
		assert.equal(existsSync(join(workflowRoot, ".pi/subagents/missions")), false, "actionless workflow 不得创建自动 mission");
	} finally {
		rmSync(workflowRoot, { recursive: true, force: true });
	}
});

test("Subagent 产品策略拒绝持久管理能力并强制普通执行保持 ephemeral", () => {
	const schema = constrainSubagentParameters({ properties: { action: { type: "string" }, mission: { type: "object" }, workflowScript: { type: "string" } } });
	assert.deepEqual((schema as any).properties.action.enum, [...PRODUCT_SUBAGENT_ALLOWED_ACTIONS]);
	assert.equal((schema as any).properties.mission, undefined);
	assert.equal((schema as any).properties.workflowScript.type, "string");
	assert.deepEqual(prepareProductSubagentArguments({ workflowScript: "return 1" }), { workflowScript: "return 1", mission: false });
	assert.deepEqual(prepareProductSubagentArguments({ action: "status", id: "run-1" }), { action: "status", id: "run-1" });
	assert.throws(() => prepareProductSubagentArguments({ action: "refine" }), /outside the dev-agent product boundary/u);
	assert.throws(() => prepareProductSubagentArguments({ workflowScript: "return 1", missionId: "mission-1" }), /field 'missionId'/u);
	assert.deepEqual(
		prepareProductSubagentArguments({ workflowScript: "return 1", cwd: "/tmp/x", mission: false }),
		{ workflowScript: "return 1", cwd: "/tmp/x", mission: false },
		"产品强制的 mission:false 必须幂等接受，而不是让整次调用失败",
	);
	assert.deepEqual(prepareProductSubagentArguments({ action: "status", id: "run-1", mission: false }), { action: "status", id: "run-1" }, "action 调用不得把 mission 透传给锁定 package");
	assert.throws(() => prepareProductSubagentArguments({ workflowScript: "return 1", mission: true }), /omit it or pass mission:false/u);
	assert.throws(() => prepareProductSubagentArguments({ workflowScript: "return 1", mission: { title: "m" } }), /omit it or pass mission:false/u);
	assert.match(PRODUCT_SUBAGENT_DESCRIPTION, /Work is ephemeral/u, "工具只描述保留能力；raw mission:false 的幂等兼容由上面的执行测试证明");
});
