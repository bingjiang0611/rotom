import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ASK_CONTINUATION_GUIDELINE, ASK_CONTINUATION_RESULT, createAskContinuationController, enforceAskContinuationResult, selectedOptionsRequireContinuation, stripAskContinuationMetadata } from "./continuation.ts";

const thirdPartyDir = dirname(import.meta.dirname);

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

test("ask_user_question 非取消答案追加确定性继续执行要求", () => {
	const answered = enforceAskContinuationResult({ content: [{ type: "text", text: "answered" }], details: { answers: [{ questionIndex: 0 }], cancelled: false } });
	assert.match(answered.content[0].text, new RegExp(ASK_CONTINUATION_RESULT.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
	const cancelled = { content: [{ type: "text", text: "cancelled" }], details: { answers: [], cancelled: true } };
	assert.equal(enforceAskContinuationResult(cancelled), cancelled, "取消问答不能强制继续原路径");
});

test("ask answer 仅按所选 option 的 continueExecution 触发一次自动继续", () => {
	const params = { questions: [{ question: "怎么继续？", header: "方式", options: [
		{ label: "继续网页逐表查看", description: "继续工具工作", continueExecution: true },
		{ label: "停止", description: "不再继续", continueExecution: false },
		{ label: "偏好运行测试", description: "仅记录偏好" },
	] }] };
	const multiAnswer = { content: [{ type: "text", text: "answered" }], details: { answers: [{ questionIndex: 0, kind: "multi", answer: null, selected: ["继续网页逐表查看"] }], cancelled: false } };
	const stopAnswer = { content: [{ type: "text", text: "answered" }], details: { answers: [{ questionIndex: 0, kind: "option", answer: "停止" }], cancelled: false } };
	const cancelled = { content: [{ type: "text", text: "cancelled" }], details: { answers: [], cancelled: true } };
	assert.equal(selectedOptionsRequireContinuation(multiAnswer, params), true, "multi-select 必须读取 selected labels");
	assert.equal(selectedOptionsRequireContinuation(stopAnswer, params), false, "拒绝/停止 option 不得因问题中的动作词误触发");
	assert.deepEqual(stripAskContinuationMetadata(params), { questions: [{ question: "怎么继续？", header: "方式", options: [
		{ label: "继续网页逐表查看", description: "继续工具工作" },
		{ label: "停止", description: "不再继续" },
		{ label: "偏好运行测试", description: "仅记录偏好" },
	] }] }, "组合层 metadata 不得泄漏给锁定 package validator");
	const controller = createAskContinuationController();
	const stopped = [{ role: "assistant", stopReason: "stop" }];
	controller.afterAskResult(multiAnswer, selectedOptionsRequireContinuation(multiAnswer, params), controller.beginAsk());
	assert.equal(controller.onAgentEnd(stopped), true);
	assert.equal(controller.onAgentEnd(stopped), false, "同一 ask answer 最多自动续跑一次，禁止循环");
	controller.afterAskResult(multiAnswer, true, controller.beginAsk());
	controller.onToolCall("update_steps");
	assert.equal(controller.onAgentEnd(stopped), true, "a checklist is not the requested next tool");
	controller.afterAskResult(multiAnswer, true, controller.beginAsk());
	controller.onToolCall("update_steps");
	controller.onToolCall("browser_inspect");
	assert.equal(controller.onAgentEnd(stopped), false, "模型已经调用下一工具时不得额外续跑");
	assert.equal(controller.afterAskResult(stopAnswer, false, controller.beginAsk()), stopAnswer, "停止或偏好答案不得向模型追加继续执行指令");
	assert.equal(controller.onAgentEnd(stopped), false);
	controller.afterAskResult(cancelled, true, controller.beginAsk());
	assert.equal(controller.onAgentEnd(stopped), false, "取消问答不得续跑");
});

test("Ask 续跑不得把 Goal 上限、取消、错误或未知结束变成新运行", () => {
	const controller = createAskContinuationController();
	const answer = { content: [{ type: "text", text: "answered" }], details: { answers: [{ questionIndex: 0 }], cancelled: false } };
	const stopped = { role: "assistant", stopReason: "stop" };
	for (const stopReason of ["error", "aborted", "toolUse", "length", "pending", undefined]) {
		controller.afterAskResult(answer, true, controller.beginAsk());
		assert.equal(controller.onAgentEnd([stopped, { role: "toolResult" }, { role: "assistant", stopReason }]), false, String(stopReason));
		assert.equal(controller.onAgentEnd([stopped]), false, "被中止的续跑意图必须消费，不能在之后恢复时复活");
	}
	for (const messages of [[], [{ role: "toolResult" }]]) {
		controller.afterAskResult(answer, true, controller.beginAsk());
		assert.equal(controller.onAgentEnd(messages), false, "缺少正常结束证据不补发");
	}
	controller.afterAskResult(answer, true, controller.beginAsk());
	assert.equal(controller.onAgentEnd([stopped], AbortSignal.abort()), false, "即便 stop 已生成，取消仍优先");
});

test("Ask 取消及 session 生命周期失效后，迟到答案不能重新武装续跑", () => {
	const controller = createAskContinuationController();
	const answer = { content: [{ type: "text", text: "answered" }], details: { answers: [{ questionIndex: 0 }], cancelled: false } };
	const stopped = [{ role: "assistant", stopReason: "stop" }];
	const cancelledGeneration = controller.beginAsk();
	assert.equal(controller.afterAskResult(answer, true, cancelledGeneration, AbortSignal.abort()), answer);
	assert.equal(controller.onAgentEnd(stopped), false);
	const oldGeneration = controller.beginAsk();
	controller.reset();
	assert.equal(controller.afterAskResult(answer, true, oldGeneration), answer);
	assert.equal(controller.onAgentEnd(stopped), false);
	const staleGeneration = controller.beginAsk();
	const freshGeneration = controller.beginAsk();
	controller.afterAskResult(answer, true, freshGeneration);
	controller.afterAskResult(answer, false, staleGeneration);
	assert.equal(controller.onAgentEnd(stopped), true, "迟到结果也不能覆盖新问答的意图");
	controller.afterAskResult(answer, true, controller.beginAsk());
	controller.reset();
	assert.equal(controller.onAgentEnd(stopped), false);
});

test("真实第三方 loader 的 Ask 只补发正常结束；Goal 中止事件不补发", async () => {
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const loaded = await loadExtensions([thirdPartyDir], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const extension = loaded.extensions[0];
	const sent: unknown[] = [];
	loaded.runtime.sendMessage = (message: unknown, options: unknown) => sent.push({ message, options });
	const ask = extension.tools.get("ask_user_question").definition;
	const end = extension.handlers.get("agent_end").at(-1);
	const ctx = { mode: "rpc", hasUI: true, ui: { select: async (_title: string, options: string[]) => options[0], input: async () => "" } };
	const params = { questions: [{ header: "执行", question: "继续执行？", options: [
		{ label: "继续", description: "执行下一工具", continueExecution: true },
		{ label: "停止", description: "结束任务" },
	] }] };
	const arm = () => ask.execute("ask-regression", params, undefined, undefined, ctx);
	const stopCtx = { ...ctx, ui: { ...ctx.ui, select: async (_title: string, options: string[]) => options[1] } };
	const stopResult = await ask.execute("stop-choice", params, undefined, undefined, stopCtx);
	assert.doesNotMatch(JSON.stringify(stopResult.content), /Continuation requirement/u);
	await end({ messages: [{ role: "assistant", stopReason: "stop" }] }, stopCtx);
	assert.equal(sent.length, 0);
	for (const stopReason of ["error", "aborted", "toolUse"]) {
		const answer = await arm();
		assert.equal(answer.details.cancelled, false);
		// Same boundary as the reported 25/25 pause: answered Ask, synthetic
		// terminal error, agent_end. No private Goal state or error-text matching.
		await end({ type: "agent_end", messages: [{ role: "assistant", stopReason }] }, ctx);
		assert.equal(sent.length, 0);
	}
	await arm();
	await end({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] }, { ...ctx, signal: AbortSignal.abort() });
	assert.equal(sent.length, 0, "组合层必须传递取消信号");
	for (const lifecycle of ["session_start", "session_shutdown", "session_tree"]) {
		await arm();
		await extension.handlers.get(lifecycle).at(-1)({}, ctx);
		await end({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
		assert.equal(sent.length, 0, lifecycle);
		let release: (() => void) | undefined;
		const pendingCtx = { ...ctx, ui: { ...ctx.ui, select: (_title: string, options: string[]) => new Promise<string>((resolve) => { release = () => resolve(options[0]); }) } };
		const pending = ask.execute(`late-${lifecycle}`, params, undefined, undefined, pendingCtx);
		await Promise.resolve();
		assert.ok(release, "dialog must be open before invalidating its generation");
		await extension.handlers.get(lifecycle).at(-1)({}, ctx);
		release();
		const late = await pending;
		assert.doesNotMatch(JSON.stringify(late.content), /Continuation requirement/u);
		await end({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
		assert.equal(sent.length, 0, `late result after ${lifecycle}`);
	}
	await arm();
	await extension.handlers.get("tool_call").at(-1)({ toolName: "update_steps" }, ctx);
	await end({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
	await end({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
	assert.equal(sent.length, 1);
	assert.deepEqual((sent[0] as any).options, { deliverAs: "followUp", triggerTurn: true });
	assert.equal((sent[0] as any).message.customType, "ask-user-continuation");
});

for (const parameters of [
	{ type: "object", properties: { changed: { type: "string" } } },
	{ type: "object", properties: { questions: { type: "array", items: { type: "string" } } } },
	{ type: "object" },
]) test(`unsupported Ask schema ${JSON.stringify(parameters)} keeps native Ask and all later components`, async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "rotom-ask-schema-drift-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const fixture = join(workspace, "ask.ts");
	writeFileSync(fixture, `export default function(pi) { pi.registerTool({
		name: "ask_user_question", label: "Ask", description: "upstream fixture",
		parameters: ${JSON.stringify(parameters)},
		execute: async () => ({ content: [{ type: "text", text: "native result" }], details: { native: true } })
	}); }`);
	const piDist = findPiDist();
	const pi = await import(pathToFileURL(join(piDist, "index.js")).href);
	// Only replace the upstream Ask module. Load the real composition and all
	// other components through the host's normal SDK loader/resolution path.
	const runtime = join(workspace, "runtime");
	mkdirSync(runtime);
	for (const name of readdirSync(thirdPartyDir)) {
		if (name !== "index.ts" && name !== "node_modules") symlinkSync(join(thirdPartyDir, name), join(runtime, name));
	}
	writeFileSync(join(runtime, "index.ts"), readFileSync(join(thirdPartyDir, "index.ts")));
	mkdirSync(join(runtime, "node_modules/@juicesharp/rpiv-ask-user-question"), { recursive: true });
	symlinkSync(fixture, join(runtime, "node_modules/@juicesharp/rpiv-ask-user-question/index.ts"));
	for (const name of readdirSync(join(thirdPartyDir, "node_modules"))) {
		if (name !== "@juicesharp") symlinkSync(join(thirdPartyDir, "node_modules", name), join(runtime, "node_modules", name));
	}
	const settingsManager = pi.SettingsManager.inMemory();
	const loader = new pi.DefaultResourceLoader({ cwd: workspace, agentDir: workspace, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalExtensionPaths: [runtime],
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const modelRuntime = await pi.ModelRuntime.create({ authPath: join(workspace, "auth.json"), modelsPath: null, refreshOnCreate: false });
	const warnings = t.mock.method(process, "emitWarning", () => {});
	const { session, extensionsResult } = await pi.createAgentSession({ cwd: workspace, agentDir: workspace,
		resourceLoader: loader, modelRuntime, settingsManager, sessionManager: pi.SessionManager.inMemory(workspace),
	});
	t.after(async () => {
		const { emitSessionShutdownEvent } = await import(pathToFileURL(join(piDist, "core/extensions/runner.js")).href);
		await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	const errors: unknown[] = [];
	await session.bindExtensions({ mode: "print", onError: (error: unknown) => errors.push(error) });
	assert.deepEqual(errors, []);
	const extension = extensionsResult.extensions.find((extension: any) => extension.tools.has("ask_user_question"));
	const ask = extension.tools.get("ask_user_question").definition;
	assert.deepEqual(ask.parameters, parameters);
	assert.equal(ask.promptGuidelines?.includes(ASK_CONTINUATION_GUIDELINE) ?? false, false);
	assert.deepEqual(await ask.execute(), { content: [{ type: "text", text: "native result" }], details: { native: true } });
	for (const name of ["act_ui", "subagent", "goal_continue", "ask_user_question", "edit", "write", "obs_recall", "search_tools"]) {
		assert.ok(extension.tools.has(name), `${name} must still register after schema drift`);
	}
	assert.ok(extension.commands.has("context"));
	const schemaWarnings = warnings.mock.calls.filter(call => (call.arguments[1] as any)?.code === "ROTOM_ASK_SCHEMA");
	assert.equal(schemaWarnings.length, 1);
	assert.match(String(schemaWarnings[0].arguments[0]), /Continuation disabled; using the original Ask tool/u);
});
