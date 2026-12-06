// `request_human` is the only operation whose normal outcome is "a person did nothing".
// These cases pin the client contract: the reason reaches the card, the decision is reported
// as-is (an unavailable card is not a cancel), and an old relay is refused before the model
// waits two minutes for a card that can never appear.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { allowPolicyFor, findPiDependency, findPiDist } from "./browser-test-helpers.ts";
import { BROWSER_HUMAN_DECISIONS_V1 } from "./browser-relay.ts";
import { sanitizeHumanInterventionV1 } from "./browser-relay-sanitize-action.ts";

test("human intervention 回报按 decision 校验，unavailable 不被当成 cancel", () => {
	for (const decision of BROWSER_HUMAN_DECISIONS_V1)
		assert.equal(sanitizeHumanInterventionV1({ kind: "rotom-browser-human-intervention", decision })?.decision, decision);
	assert.deepEqual(sanitizeHumanInterventionV1({ kind: "rotom-browser-human-intervention", decision: "continue", origin: "https://shop.test", reason: "确认", waitedMs: 4200, installations: 1 }), {
		decision: "continue", origin: "https://shop.test", reason: "确认", waitedMs: 4200, installations: 1,
	});
	assert.equal(sanitizeHumanInterventionV1({ kind: "rotom-browser-human-intervention", decision: "continue", origin: "chrome://extensions/" })?.origin, undefined, "内部页 origin 不回报");
	assert.equal(sanitizeHumanInterventionV1({ kind: "rotom-browser-human-intervention", decision: "continue", reason: "x".repeat(400) })?.reason!.length, 280);
	assert.throws(() => sanitizeHumanInterventionV1({ kind: "rotom-browser-human-intervention" }), /decision 无效/u);
	assert.throws(() => sanitizeHumanInterventionV1({ kind: "rotom-browser-observation", decision: "continue" }), /无效/u);
	assert.throws(() => sanitizeHumanInterventionV1({ kind: "rotom-browser-human-intervention", decision: "maybe" }), /decision 无效/u);
});

test("browser_inspect request_human 下发 reason/timeoutMs，并把判定原样交给模型", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "pi-browser-human-"));
	const piDist = findPiDist();
	const loaderUrl = pathToFileURL(join(piDist, "core/extensions/loader.js")).href;
	const [{ loadExtensions, loadExtensionFromFactory }, { SessionManager }] = await Promise.all([
		import(loaderUrl),
		import(pathToFileURL(join(piDist, "core/session-manager.js")).href),
	]);
	const { createJiti } = await import(pathToFileURL(findPiDependency(piDist, "jiti/lib/jiti.mjs")).href);
	const jiti = createJiti(loaderUrl, { moduleCache: false, alias: {
		"@earendil-works/pi-ai": join(piDist, "core/extensions/pi-ai-extension-view.js"),
		"@earendil-works/pi-coding-agent": join(piDist, "index.js"),
	} });
	const { createBrowserRelayExtensionV1 } = await jiti.import(join(process.cwd(), "rotom/extensions/browser/index.ts")) as any;
	await allowPolicyFor(workspace);
	const loaded = await loadExtensions([], workspace);
	const humanPayloads: Array<Record<string, unknown>> = [];
	let decision = "continue";
	let missingCapability = false;
	const relay = {
		requireCapability(_capability: string, message: string) { if (missingCapability) throw new Error(message); },
		get closed() { return false; },
		close() {},
		get leaseToken() { return undefined; },
		get keepTabs() { return false; },
		get socketPath() { return join(workspace, "relay.sock"); },
		async request(operation: string, payload: Record<string, unknown>) {
			if (operation === "tabs") return { schemaVersion: 1, kind: "rotom-browser-tabs", tabs: [{ name: "pay", tabId: 41, documentGeneration: 1, url: "https://example.test/pay", title: "pay", status: "complete", current: true, browserActive: false, ownership: "agent", relayAttached: true }] };
			if (operation !== "request_human") throw new Error(`unexpected operation ${operation}`);
			humanPayloads.push(payload);
			return { schemaVersion: 1, kind: "rotom-browser-human-intervention", decision, origin: "https://example.test", reason: typeof payload.reason === "string" ? payload.reason : "页面需要你确认后才能继续。", waitedMs: 1_500, installations: 1 };
		},
	};
	const browser = await loadExtensionFromFactory(createBrowserRelayExtensionV1({
		async connectRelay() { return relay; },
		openArtifactStore: async () => (await import("./browser-relay.ts")).BrowserArtifactStoreV1.open(),
	}), workspace, undefined, loaded.runtime, join(process.cwd(), "rotom/extensions/browser"));
	const session = SessionManager.inMemory(workspace);
	loaded.runtime.appendEntry = () => {};
	loaded.runtime.getAllTools = () => [];
	loaded.runtime.getCommands = () => [];
	loaded.runtime.refreshTools = () => {};
	const ctx: any = { cwd: workspace, sessionManager: session, mode: "print", hasUI: true, ui: { notify() {}, setStatus() {}, async confirm() { return true; }, async select() { return "允许一次"; }, theme: { fg: (_color: string, value: string) => value } } };
	try {
		await new Promise((resolve) => setImmediate(resolve));
		for (const handler of browser.handlers.get("session_start") ?? []) await handler({ type: "session_start", reason: "startup" }, ctx);
		const inspect = browser.tools.get("browser_inspect")?.definition;
		assert.ok(inspect);
		const answered = await inspect.execute("human-1", { operation: "request_human", tabName: "pay", reason: "完成支付验证", timeoutMs: 30_000 }, undefined, undefined, ctx);
		assert.equal(answered.details.kind, "browser-human-intervention");
		assert.equal(answered.details.decision, "continue");
		assert.equal(answered.details.origin, "https://example.test");
		assert.equal(humanPayloads.at(-1)!.reason, "完成支付验证");
		assert.equal(humanPayloads.at(-1)!.timeoutMs, 30_000);
		assert.match(answered.content[0].text, /continue/u, "判定必须出现在模型可见文本里");
		// 超时与不可用是不同结论，不能被折叠成 cancel
		decision = "timeout";
		const timedOut = await inspect.execute("human-2", { operation: "request_human", tabName: "pay" }, undefined, undefined, ctx);
		assert.equal(timedOut.details.decision, "timeout");
		decision = "unavailable";
		const unavailable = await inspect.execute("human-3", { operation: "request_human", tabName: "pay" }, undefined, undefined, ctx);
		assert.equal(unavailable.details.decision, "unavailable");
		await assert.rejects(() => inspect.execute("human-4", { operation: "request_human", tabName: "pay", reason: "x".repeat(400) }, undefined, undefined, ctx), /280/u);
		await assert.rejects(() => inspect.execute("human-5", { operation: "request_human", tabName: "pay", timeoutMs: 10 }, undefined, undefined, ctx), /timeoutMs/u);
		// 旧扩展没有卡片能力时必须先拒绝：否则模型会等满两分钟却什么都没显示
		missingCapability = true;
		const sent = humanPayloads.length;
		await assert.rejects(() => inspect.execute("human-6", { operation: "request_human", tabName: "pay" }, undefined, undefined, ctx), /chrome:\/\/extensions/u);
		assert.equal(humanPayloads.length, sent, "能力缺失时不发请求");
	} finally {
		for (const handler of browser.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, ctx);
		await rm(workspace, { recursive: true, force: true });
	}
});
