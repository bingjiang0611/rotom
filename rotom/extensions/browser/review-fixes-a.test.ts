import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { allowPolicyFor, findPiDependency, findPiDist } from "./browser-test-helpers.ts";

test("browser_execute/inspect review fixes: shared batch, routing, budget, wait_for and devtools boundary", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "pi-browser-review-fixes-"));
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
	const calls: Array<{ operation: string; payload: Record<string, unknown> }> = [];
	const tabs = new Map<string, { tabId: number; url: string; documentGeneration: number; current: boolean; browserActive: boolean; ownership: "agent" | "claimed"; relayAttached: boolean }>();
	tabs.set("form", { tabId: 41, url: "https://example.test/form", documentGeneration: 1, current: true, browserActive: false, ownership: "agent", relayAttached: true });
	let interactMode: "ok" | "approval" = "ok";
	const observationValue = (name: string, tab: any, extra: Record<string, unknown> = {}) => ({
		schemaVersion: 1, kind: "rotom-browser-observation", tabName: name, ...tab, observationEpoch: 2, title: "safe", status: "complete",
		nodes: [{ ref: `ax_${tab.documentGeneration}_1`, role: "textbox", name: "Email", states: [] }, { ref: `ax_${tab.documentGeneration}_2`, role: "button", name: "Save", states: [] }],
		truncated: false, contentCoverage: "rendered-dom", contentComplete: false, ...extra,
	});
	const relay = {
		get closed() { return false; },
		close() {},
		get leaseToken() { return undefined; },
		get keepTabs() { return false; },
		get socketPath() { return join(workspace, "relay.sock"); },
		async request(operation: string, payload: Record<string, unknown>) {
			calls.push({ operation, payload });
			const name = String(payload.tabName ?? [...tabs.keys()][0]);
			if (operation === "tabs") return { schemaVersion: 1, kind: "rotom-browser-tabs", tabs: [...tabs.entries()].map(([tabName, tab]) => ({ name: tabName, ...tab, title: "form", status: "complete" })) };
			if (operation === "open") {
				for (const tab of tabs.values()) tab.current = false;
				const tab = { tabId: 42, url: String(payload.url), documentGeneration: 1, current: true, browserActive: false, ownership: "agent" as const, relayAttached: true };
				tabs.set(String(payload.tabName), tab);
				return observationValue(String(payload.tabName), tab);
			}
			if (operation === "navigate") {
				const tab = tabs.get(name);
				assert.ok(tab);
				tab.documentGeneration += 1;
				tab.url = String(payload.url ?? tab.url);
				return observationValue(name, tab);
			}
			if (operation === "snapshot" || operation === "snapshot_visible" || operation === "switch" || operation === "wait" || operation === "read_full") {
				const tab = tabs.get(name);
				assert.ok(tab);
				const huge = payload.__huge === true ? Array.from({ length: 24 }, (_, index) => ({ ref: `ax_${tab.documentGeneration}_${index + 100}`, role: "document-text", name: `node-${index}-${"x".repeat(9000)}`, states: [] })) : undefined;
				return observationValue(name, tab, huge === undefined ? {} : { nodes: huge });
			}
			if (operation === "wait_for") return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: 41, documentGeneration: 1, state: payload.waitState, matched: true, timedOut: false, elapsedMs: 1 };
			if (operation === "extract") return { schemaVersion: 1, kind: "rotom-browser-extract", tabName: name, tabId: 41, documentGeneration: 1, extract: payload.extract, data: [{ text: "Save", href: "https://example.test/save?token=secret#frag" }, ...Array.from({ length: 60 }, (_, index) => ({ text: `link-${index}-${"y".repeat(900)}`, href: "https://example.test/x" }))] };
			if (operation === "interact") {
				if (interactMode === "approval") {
					interactMode = "ok";
					return { schemaVersion: 1, kind: "needs-approval", tabName: name, origin: "https://example.test", capability: "interact", reason: "origin" };
				}
				const tab = tabs.get(name);
				assert.ok(tab);
				return { schemaVersion: 1, kind: "rotom-browser-interaction-result", actionId: payload.actionId, action: payload.action, acknowledged: true, effect: { dispatch: "mouse", target: { changed: true } }, readback: observationValue(name, tab) };
			}
			if (operation === "close") {
				tabs.delete(name);
				return { schemaVersion: 1, kind: "rotom-browser-close", tabName: name, closed: 1 };
			}
			throw new Error(`unexpected operation ${operation}`);
		},
	};
	const browser = await loadExtensionFromFactory(createBrowserRelayExtensionV1({
		async connectRelay() { return relay; },
		openArtifactStore: async () => (await import("./browser-relay-artifacts.ts")).BrowserArtifactStoreV1.open(),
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
		const execute = browser.tools.get("browser_execute")?.definition;
		const devtools = browser.tools.get("browser_devtools")?.definition;
		assert.ok(inspect && execute && devtools);
		// C3: resident browser_inspect has no network_body; deferred devtools still exposes it.
		assert.equal(JSON.stringify(inspect.parameters).includes("network_body"), false);
		assert.equal(JSON.stringify(devtools.parameters).includes("network_body"), true);
		await assert.rejects(() => inspect.execute("no-network-body", { operation: "network_body", tabName: "form", requestId: "r1" }, undefined, undefined, ctx), /operation 无效/u);
		// C2: wait_for text is a waiting predicate, not a snapshot query filter.
		calls.length = 0;
		const waited = await inspect.execute("wait-for-text", { operation: "wait_for", tabName: "form", waitState: "text", text: "Saved", timeoutMs: 1000 }, undefined, undefined, ctx);
		assert.equal(waited.details.matched, true);
		assert.equal(calls.at(-1)?.operation, "wait_for");
		assert.equal(calls.at(-1)?.payload.text, "Saved");
		// H4: extract response from relay remains sanitized by the relay and reachable from inspect.
		const extracted = await inspect.execute("extract-link", { operation: "extract", tabName: "form", extract: "links" }, undefined, undefined, ctx);
		assert.equal(extracted.details.extract, "links");
		assert.equal(calls.at(-1)?.operation, "extract");
		// C1: browser_execute shares batch validation and stops on details.completed !== true.
		calls.length = 0;
		const tooMany = await execute.execute("execute-too-many", { tabName: "form", actions: Array.from({ length: 11 }, () => ({ action: "click", targetRef: "ax_1_1" })) }, undefined, undefined, ctx);
		assert.equal(tooMany.details.ok, false);
		assert.match(JSON.stringify(tooMany.details), /最多 10 步/u);
		assert.equal(calls.filter((call) => call.operation === "interact").length, 0);
		interactMode = "approval";
		calls.length = 0;
		const stopped = await execute.execute("execute-approval", { tabName: "form", actions: [{ action: "click", targetRef: "ax_1_1" }, { action: "click", targetRef: "ax_1_2" }] }, undefined, undefined, ctx);
		assert.equal(stopped.details.ok, false);
		assert.equal(calls.filter((call) => call.operation === "interact").length, 1, "needs-approval 后不再派发下一步");
		assert.equal(stopped.details.steps.find((step: any) => step.step === "actions").result.completed, false);
		// C4: open:false + url routes to navigate; autoClose only closes a tab opened by this call.
		calls.length = 0;
		const navigated = await execute.execute("execute-navigate", { tabName: "form", url: "https://example.test/next", open: false, autoClose: true }, undefined, undefined, ctx);
		assert.equal(navigated.details.ok, true);
		assert.equal(calls.some((call) => call.operation === "navigate"), true);
		assert.equal(calls.some((call) => call.operation === "open"), false);
		assert.equal(calls.some((call) => call.operation === "close"), false, "非本调用打开的 tab 不得 autoClose");
		const conflictOpen = await execute.execute("execute-conflict", { tabName: "form", open: true, navigate: "back" }, undefined, undefined, ctx);
		assert.equal(conflictOpen.details.ok, false);
		assert.match(JSON.stringify(conflictOpen.details), /互斥/u);
		const conflictUrl = await execute.execute("execute-conflict-url", { tabName: "form", url: "https://example.test/a", navigate: "back" }, undefined, undefined, ctx);
		assert.equal(conflictUrl.details.ok, false);
		assert.match(JSON.stringify(conflictUrl.details), /互斥/u);
		calls.length = 0;
		const opened = await execute.execute("execute-open-close", { tabName: "fresh", url: "https://example.test/fresh", open: true, autoClose: true }, undefined, undefined, ctx);
		assert.equal(opened.details.ok, true);
		assert.equal(calls.some((call) => call.operation === "open"), true);
		assert.equal(calls.some((call) => call.operation === "close"), true);
		// H5: oversized final payload is bounded inside browser_execute instead of throwing after mutation.
		const hugeObservation = observationValue("form", tabs.get("form")!, { nodes: Array.from({ length: 600 }, (_, index) => ({ ref: `ax_1_${index + 100}`, role: "document-text", name: `node-${index}-${"x".repeat(4096)}`, states: [] })) });
		const originalRequest = relay.request;
		relay.request = async (operation: string, payload: Record<string, unknown>) => {
			if (operation === "snapshot" || operation === "snapshot_visible") return hugeObservation;
			return originalRequest(operation, payload);
		};
		const huge = await execute.execute("execute-huge", { tabName: "form", extract: "links", snapshot: true }, undefined, undefined, ctx);
		assert.equal(huge.details.ok, true);
		assert.equal(huge.details.truncated, true);
		assert.ok(Buffer.byteLength(huge.content[0].text, "utf8") <= 128 * 1024, "fenced output must stay under 128 KiB");
		relay.request = originalRequest;
	} finally {
		for (const handler of browser.handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "quit" }, ctx);
		await rm(workspace, { recursive: true, force: true });
	}
});
