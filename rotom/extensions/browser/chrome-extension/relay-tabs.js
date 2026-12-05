// // Owned-tab bookkeeping: create, close, look up, quota-check and report status.
import { operationChrome } from "./operation-chrome.js";
import { listedOwnedTabStatus, relayUrl as safeUrl, reportableRelayUrl, retireOwnedTabName } from "./tab-list-status.js";
import { releaseDiscardProtection } from "./relay-attach.js";
import { forgetConsoleTabV1 } from "./relay-capture.js";
import { observation } from "./relay-observation.js";
import { childSessionsByTabId, focusCoordinator, owned, persistState, tabReservations } from "./relay-state.js";

export async function createAgentWindowTab(state, url) {
	const chrome = globalThis.chrome;
	if (Number.isInteger(state.agentWindowId)) {
		const existing = await chrome.windows.get(state.agentWindowId).catch(() => undefined);
		if (existing) return chrome.tabs.create({ windowId: state.agentWindowId, url, active: false });
		state.agentWindowId = undefined;
	}
	focusCoordinator.markAgentActivity();
	const created = await chrome.windows.create({ url, focused: false, type: "normal" });
	if (!Number.isInteger(created?.id)) throw new Error("agent window creation failed");
	state.agentWindowId = created.id;
	const tab = (created.tabs ?? []).find((candidate) => Number.isInteger(candidate?.id));
	if (!tab) throw new Error("agent window tab unavailable");
	return tab;
}
export async function closeOwned(state, name, assertOperation = () => undefined) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	assertOperation();
	const item = state.tabsByName.get(name);
	if (!item) return false;
	// Keep a retiring ID unavailable to concurrent sessions until cleanup settles.
	tabReservations.add(item.tabId);
	state.tabsByName.delete(name);
	retireOwnedTabName(state.retiredTabNames, name, "closed by the relay (close request or failed open/claim cleanup)");
	childSessionsByTabId.delete(item.tabId);
	forgetConsoleTabV1(item.tabId);
	if (state.currentTabName === name) state.currentTabName = undefined;
	try {
		try { await chrome.debugger.detach({ tabId: item.tabId }); } catch { /* already detached or retired */ }
		if (item.ownership !== "claimed") try { await chrome.tabs.remove(item.tabId); } catch { /* already closed or retired */ }
		else await releaseDiscardProtection(chrome, item);
		await persistState();
		return true;
	} finally { tabReservations.delete(item.tabId); }
}
export async function closeOwnedIdentity(state, name, tabId, expectedItem, assertOperation) {
	assertOperation();
	const current = state.tabsByName.get(name);
	if (current === expectedItem && current?.tabId === tabId) await closeOwned(state, name, assertOperation);
	// Never clean up a name/ID that has been rebound to another owner.
}
export async function closeAllOwned(state, assertOperation = () => undefined) {
	for (const name of [...state.tabsByName.keys()]) await closeOwned(state, name, assertOperation);
	assertOperation();
	state.currentTabName = undefined;
	await persistState();
}
export async function assertOwnedWithin(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const tab = await chrome.tabs.get(item.tabId);
	if (!tab || tab.id !== item.tabId) throw new Error("owned tab lost");
	return tab;
}

export async function waitForTab(name, item, payload, assertSession) {
	const chrome = operationChrome(globalThis.chrome, assertSession);
	const timeoutMs = Number.isInteger(payload.timeoutMs) && payload.timeoutMs >= 0 && payload.timeoutMs <= 300_000 ? payload.timeoutMs : 30_000;
	const expectedStatus = payload.status === undefined ? "complete" : payload.status;
	if (expectedStatus !== "complete" && expectedStatus !== "loading") throw new Error("wait status invalid");
	const expectedUrl = payload.url === undefined ? undefined : safeUrl(payload.url);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		assertSession();
		const tab = await chrome.tabs.get(item.tabId);
		if (!tab) throw new Error("owned tab lost");
		const target = (await chrome.debugger.getTargets()).find((candidate) => candidate.tabId === item.tabId && candidate.id === item.targetId && candidate.type === "page");
		if (!target || typeof target.url !== "string") throw new Error("owned debugger target identity changed");
		const statusMatches = (tab.status === "complete" ? "complete" : "loading") === expectedStatus;
		const urlMatches = expectedUrl === undefined || reportableRelayUrl(target.url) === expectedUrl;
		if (statusMatches && urlMatches) {
			assertSession();
			const result = await observation(name, item, assertSession);
			assertSession();
			return result;
		}
		if (Date.now() >= deadline) throw new Error("browser wait timeout");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
export async function tabStatusValue(state, name, item, targets, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const tab = await chrome.tabs.get(item.tabId);
	const target = targets.find((candidate) => candidate.tabId === item.tabId && candidate.id === item.targetId && candidate.type === "page");
	let targetUrl;
	if (target && typeof target.url === "string") {
		try { targetUrl = safeUrl(target.url); } catch { /* unsupported navigation remains owned but detached */ }
	}
	const listed = listedOwnedTabStatus({ name, item, tab, targetUrl, targetAttached: target?.attached, currentTabName: state.currentTabName });
	assertOperation();
	Object.assign(item, listed.state);
	if (targetUrl === undefined) childSessionsByTabId.delete(item.tabId);
	return listed.value;
}
