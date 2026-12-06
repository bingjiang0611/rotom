// Shared fixture: a real service worker module graph behind a deterministic Chrome API.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createOperationGuard } from "./chrome-extension/operation-guard.js";
import { collectListedOwnedTabs } from "./chrome-extension/tab-list-status.js";

export const deferred = () => Promise.withResolvers();
export const event = () => ({ addListener() {}, removeListener() {} });
export async function worker(t, pendingMethod) {
	const calls = [];
	const entered = deferred(); const release = deferred();
	const api = {
		debugger: { onEvent: event(), onDetach: event(), async getTargets() { return [{ tabId: 1, id: "target", type: "page", attached: false, url: "https://example.test" }]; }, async attach() {}, async detach() { calls.push("detach"); }, async sendCommand(_target, method) { calls.push(method); if (method === pendingMethod) { entered.resolve(); return release.promise; } return {}; } },
		tabs: { onRemoved: event(), onUpdated: event(), onCreated: event(), onActivated: event(), async get() { return { id: 1, status: "complete" }; }, async remove() { calls.push("remove"); } },
		windows: { onFocusChanged: event() }, tabGroups: {}, storage: { session: { async set() {} } },
		// T22 wires a top-level downloads listener; Chrome MV3 enforces maxListeners=1 on
		// onDeterminingFilename and throws synchronously if registered twice (Status code: 15).
		downloads: { onDeterminingFilename: (() => { let count = 0; return { addListener() { count += 1; if (count > 1) throw new Error("Too many listeners for downloads.onDeterminingFilename"); }, removeListener() { count = Math.max(0, count - 1); } }; })(), async search() { return []; }, async cancel() {} },
		alarms: { onAlarm: event() }, runtime: { onStartup: event(), onInstalled: event() }, action: { onClicked: event(), setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
	};
	globalThis.chrome = api;
	t.after(() => { delete globalThis.chrome; });
	let source = await readFile(new URL("./chrome-extension/service-worker.js", import.meta.url), "utf8");
	source = source.replace(/from "(\.\/[^"]+)"/gu, (_, path) => `from ${JSON.stringify(new URL(path, new URL("./chrome-extension/", import.meta.url)).href)}`);
	assert.equal(source.split("void startRelay();").length, 2);
	source = source.replace("void startRelay();", "");
	// The worker is a thin entry now: importing it proves the whole graph evaluates under the
	// fake API, while the exercised internals come from the modules that own them.
	await import(`data:text/javascript;base64,${Buffer.from(source + `\n// ${Math.random()}`).toString("base64")}`);
	const surface = await Promise.all(["./relay-attach.js", "./relay-full-read.js", "./relay-interaction-target.js", "./relay-interaction.js", "./relay-observation.js", "./relay-operations.js", "./relay-state.js", "./relay-tabs.js"]
		.map((path) => import(new URL(`./chrome-extension/${path.slice(2)}`, import.meta.url).href)));
	const mod = Object.assign({}, ...surface);
	return { mod, api, calls, entered, release };
}


// Execute the real worker against a deterministic CDP fixture. This proves command
// ordering and evidence plumbing, not Chrome's native default keyboard behavior.
export async function keyboardFixture(t, { scope = "r", focus = true, onKey, onFocus } = {}) {
	const { mod, api } = await worker(t);
	const commands = [], chips = [];
	const document = { activeElement: null };
	const input = { value: "http://127.0.0.1:17472/oauth/callback", isConnected: true, disabled: false, ownerDocument: document, getRootNode: () => document };
	const ref = scope === "r" ? "ax_1_1" : `ax_1_${scope}_1`;
	const item = { tabId: 1, targetId: "target", documentGeneration: 1, lastObservationNodes: [{ ref, role: "textbox", name: "Redirect (Callback) URLs", states: [] }] };
	if (scope !== "r") mod.childSessionsByTabId.set(1, new Map([["child", { scopeId: scope, sessionId: "child", ready: Promise.resolve() }]]));
	api.tabs.get = async () => ({ id: 1, windowId: 2, status: "complete", url: "https://example.test" });
	api.tabs.query = async () => [{ id: 1, windowId: 2, active: false }, { id: 3, windowId: 2, active: true }];
	api.tabs.update = async (id, properties) => { commands.push({ method: "tabs.update", id, properties }); };
	api.windows.get = async () => ({ focused: false });
	api.debugger.sendCommand = async (debuggee, method, params) => {
		commands.push({ debuggee, method, params });
		if (method === "DOM.resolveNode") return { object: { objectId: "input" } };
		if (method === "DOM.focus") { document.activeElement = focus ? input : null; onFocus?.({ input, item, mod }); }
		if (method === "Runtime.callFunctionOn" && params.objectId === "input") return { result: { value: Function(`return (${params.functionDeclaration})`)().call(input) } };
		if (method === "Input.dispatchKeyEvent") {
			if (params.type === "keyDown" && params.key === "Enter") { chips.push(input.value); input.value = ""; }
			await onKey?.({ params, input, item, mod });
		}
		return {};
	};
	const press = (payload = {}, guard = () => {}) => mod.performInteraction("docs", item, { actionId: "key-test", action: "keypress", targetRef: ref, key: "Enter", expect: "value=empty", ...payload }, guard);
	return { mod, api, item, input, commands, chips, press };
}
