import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { allowPolicyFor, findPiDependency, findPiDist } from "./browser-test-helpers.ts";
import { MAX_BROWSER_CHALLENGE_WAIT_MS_V1, ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1, browserChallengeWaitMsV1 } from "./browser-relay.ts";
import { sanitizeBrowserChallengeV1 } from "./browser-relay-sanitize.ts";

test("challenge 回报按 kind/status 校验，并自带下一步建议", () => {
	const cleared = sanitizeBrowserChallengeV1({ kind: "non-interactive", provider: "cloudflare", status: "cleared", url: "https://example.test/after", title: "Dashboard", waitedMs: 2400 });
	assert.deepEqual(cleared, {
		kind: "non-interactive", provider: "cloudflare", status: "cleared",
		url: "https://example.test/after", title: "Dashboard", waitedMs: 2400,
		advice: "The JavaScript shield cleared itself; the URL above is the page you asked for.",
	});
	assert.match(sanitizeBrowserChallengeV1({ kind: "interactive", provider: "turnstile", status: "needs-human" })!.advice, /ask the user/u);
	assert.match(sanitizeBrowserChallengeV1({ kind: "block", provider: "cloudflare", status: "blocked" })!.advice, /Retrying cannot succeed/u);
	assert.match(sanitizeBrowserChallengeV1({ kind: "non-interactive", provider: "cloudflare", status: "pending" })!.advice, /Keep polling/u);
	assert.equal(sanitizeBrowserChallengeV1(undefined), undefined);
	assert.deepEqual(sanitizeBrowserChallengeV1({ kind: "interactive", provider: "", status: "needs-human" }), {
		kind: "interactive", provider: "unknown", status: "needs-human",
		advice: "An interactive human check is waiting in this tab. Stop and ask the user to complete it, then continue read-only; never try to solve it.",
	});
	// A status kind cannot produce must not be rendered as a weaker existing one.
	assert.throws(() => sanitizeBrowserChallengeV1({ kind: "block", provider: "cloudflare", status: "cleared" }), /不适用于 block/u, "block 页面不能声称已自清");
	for (const invalid of ["cleared", { kind: "captcha", status: "pending" }, { kind: "block", status: "nope" }, { kind: "block", provider: "x", status: "blocked", waitedMs: -1 }])
		assert.throws(() => sanitizeBrowserChallengeV1(invalid), /browser challenge/u);
	assert.equal(sanitizeBrowserChallengeV1({ kind: "block", provider: "imperva", status: "blocked", url: "chrome-error://chromewebdata/" })!.url, undefined, "非 http(s) 最终 URL 不回报");
	assert.equal(sanitizeBrowserChallengeV1({ kind: "block", provider: "imperva", status: "blocked", title: "x".repeat(2000) })!.title!.length, 256);
});

test("challenge 等待预算来自环境变量且拒绝越界配置", () => {
	assert.equal(browserChallengeWaitMsV1({}), undefined, "未设置时由 relay 用自己的默认值");
	assert.equal(browserChallengeWaitMsV1({ [ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1]: "0" }), 0);
	assert.equal(browserChallengeWaitMsV1({ [ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1]: "4000" }), 4000);
	assert.equal(browserChallengeWaitMsV1({ [ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1]: "  " }), undefined);
	for (const invalid of ["-1", String(MAX_BROWSER_CHALLENGE_WAIT_MS_V1 + 1), "1.5", "soon"])
		assert.throws(() => browserChallengeWaitMsV1({ [ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1]: invalid }), /整数毫秒/u, invalid);
});

test("browser open/navigate 把 challenge 交给模型，interact 的 occlusion/force 如实下发", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "pi-browser-challenge-"));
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
	const openPayloads: Array<Record<string, unknown>> = [];
	const navigatePayloads: Array<Record<string, unknown>> = [];
	const interactPayloads: Array<Record<string, unknown>> = [];
	const observation = (overrides: Record<string, unknown> = {}) => ({ schemaVersion: 1, kind: "rotom-browser-observation", tabName: "guard", tabId: 41, documentGeneration: 1, observationEpoch: 2, url: "https://example.test/guard", status: "complete", contentCoverage: "rendered-dom", contentComplete: false, nodes: [], digest: "guard-digest", ...overrides });
	const shield = { kind: "non-interactive", provider: "cloudflare", status: "pending", reason: "title" };
	const cleared = { kind: "non-interactive", provider: "cloudflare", status: "cleared", url: "https://example.test/final", title: "Dashboard", waitedMs: 3200 };
	const relay = {
		get closed() { return false; },
		close() {},
		get leaseToken() { return undefined; },
		get keepTabs() { return false; },
		get socketPath() { return join(workspace, "relay.sock"); },
		async request(operation: string, payload: Record<string, unknown>) {
			if (operation === "tabs") return { schemaVersion: 1, kind: "rotom-browser-tabs", tabs: [{ name: "guard", tabId: 41, documentGeneration: 1, url: "https://example.test/guard", title: "guard", status: "complete", current: true, browserActive: false, ownership: "agent", relayAttached: true }] };
			if (operation === "open") { openPayloads.push(payload); return observation({ challenge: cleared }); }
			if (operation === "navigate") { navigatePayloads.push(payload); return observation({ documentGeneration: 2, observationEpoch: 3, challenge: shield }); }
			if (operation === "interact") {
				interactPayloads.push(payload);
				return { schemaVersion: 1, kind: "rotom-browser-interaction-result", tabName: "guard", actionId: payload.actionId, action: payload.action, acknowledged: true, effect: { dispatch: "mouse", hitTest: payload.force === true ? "skipped" : "self", target: { observed: true, changed: false }, challenge: { kind: "interactive", provider: "hcaptcha", status: "needs-human" } }, readback: observation({ observationEpoch: 4 }) };
			}
			if (operation === "snapshot" || operation === "snapshot_visible" || operation === "read_full") return observation({ challenge: shield });
			throw new Error(`unexpected operation ${operation}`);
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
		const interact = browser.tools.get("browser_interact")?.definition;
		assert.ok(inspect && interact);
		const opened = await inspect.execute("guard-open", { operation: "open", tabName: "guard", url: "https://example.test/guard" }, undefined, undefined, ctx);
		assert.equal(opened.details.challenge.status, "cleared");
		assert.equal(opened.details.challenge.url, "https://example.test/final");
		assert.match(opened.content[0].text, /JavaScript shield cleared itself/u, "模型必须看到下一步建议，而不是只有一个状态字段");
		assert.equal(opened.details.observation.tabName, "guard", "challenge 不能替代 observation");
		assert.equal(openPayloads.at(-1)!.challengeWaitMs, undefined, "未设置环境变量时不覆盖 relay 默认预算");

		const moved = await inspect.execute("guard-navigate", { operation: "navigate", tabName: "guard", url: "https://example.test/next" }, undefined, undefined, ctx);
		assert.equal(moved.details.challenge.kind, "non-interactive");
		assert.equal(moved.details.challenge.status, "pending");
		assert.match(moved.content[0].text, /Keep polling/u);

		const result = await interact.execute("guard-click", { operation: "execute", tabName: "guard", action: "click", targetRef: "ax_1_1" }, undefined, undefined, ctx);
		assert.equal(result.details.effect.hitTest, "self", "遮挡检测结果必须回传，不能被静默丢弃");
		assert.equal(result.details.effect.challenge.status, "needs-human");
		assert.equal(interactPayloads.at(-1)!.force, undefined, "force 默认不下发");

		await interact.execute("guard-force", { operation: "execute", tabName: "guard", action: "click", targetRef: "ax_1_1", force: true }, undefined, undefined, ctx);
		assert.equal(interactPayloads.at(-1)!.force, true);
		assert.equal(result.details.effect.dispatch, "mouse");
		await assert.rejects(() => interact.execute("guard-force-bad", { operation: "execute", tabName: "guard", action: "click", targetRef: "ax_1_1", force: "yes" }, undefined, undefined, ctx), /force/u);
	} finally {
		for (const handler of browser.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, ctx);
		await rm(workspace, { recursive: true, force: true });
	}
});