// // Debugger attachment: attach/re-attach, child frame sessions, discard protection
// // and the lifecycle wake a frozen tab needs.
import { invalidateCoordinateObservation } from "./coordinate-click.js";
import { PASSWORD_MANAGER_EXTENSION_IDS_V1, overlayCleanupRecordV1, removePasswordManagerOverlaysV1 } from "./extension-overlay.js";
import { withTabWake } from "./lifecycle-wake.js";
import { operationChrome } from "./operation-chrome.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { forgetConsoleTabV1 } from "./relay-capture.js";
import { OVERLAY_HEAL_WAIT_MS } from "./relay-limits.js";
import { settleWithin } from "./relay-shared.js";
import { childSessionsByTabId, findSessionItemByTabId, owned, persistState, sessionStates } from "./relay-state.js";

export async function wakeTabLifecycle(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	return withTabWake({
		item,
		assertOperation,
		sendCommand: (debuggee, method, params) => chrome.debugger.sendCommand(debuggee, method, params),
		diagnose: (message) => console.warn(`browser relay lifecycle wake failed: ${message}`),
	});
}
// Console capture is memory only: a service-worker restart drops it, and every buffer

export async function attach(item, assertOperation = () => undefined) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	assertOperation();
	const targets = await chrome.debugger.getTargets();
	assertOperation();
	if (typeof item.targetId === "string") {
		const target = targets.find((candidate) => candidate.tabId === item.tabId && candidate.id === item.targetId && candidate.type === "page");
		if (!target) throw new Error("owned debugger target identity changed");
		if (item.attached === true && item.detached !== true && target.attached === true) { await wakeTabLifecycle(item, assertOperation); return; }
		assertOperation();
		item.attached = false;
		item.detached = true;
		if (target.attached === true) {
			try {
				await chrome.debugger.sendCommand({ tabId: item.tabId }, "Page.enable");
				await chrome.debugger.sendCommand({ tabId: item.tabId }, "Accessibility.enable");
				await enableChildFrameSessions({ tabId: item.tabId }, assertOperation);
				assertOperation();
				item.attached = true; item.detached = false; await persistState(); await wakeTabLifecycle(item, assertOperation); assertOperation(); return;
			} catch { throw new Error("owned debugger target is attached by another client"); }
		}
	}
	let attachedHere = false;
	try {
		await chrome.debugger.attach({ tabId: item.tabId }, "1.3");
		attachedHere = true;
		assertOperation();
		await chrome.debugger.sendCommand({ tabId: item.tabId }, "Page.enable");
		await chrome.debugger.sendCommand({ tabId: item.tabId }, "Accessibility.enable");
		await enableChildFrameSessions({ tabId: item.tabId }, assertOperation);
		assertOperation();
		const target = (await chrome.debugger.getTargets()).find((candidate) => candidate.tabId === item.tabId && candidate.type === "page");
		if (!target || (item.targetId && item.targetId !== target.id)) throw new Error("owned debugger target identity unavailable");
		assertOperation();
		item.targetId = target.id;
		item.attached = true;
		item.detached = false;
		await persistState();
		await wakeTabLifecycle(item, assertOperation);
		assertOperation();
	} catch (error) {
		if (attachedHere) try { await chrome.debugger.detach({ tabId: item.tabId }); } catch { /* already detached */ }
		throw error;
	}
}
export function childSessionEntries(tabId) {
	return [...(childSessionsByTabId.get(tabId)?.values() ?? [])];
}
export async function enableChildFrameSessions(debuggee, assertOperation = () => undefined) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	await chrome.debugger.sendCommand(debuggee, "Target.setAutoAttach", {
		autoAttach: true,
		waitForDebuggerOnStart: false,
		flatten: true,
		filter: [{ type: "iframe", exclude: false }],
	});
}
export function registerChildSession(tabId, params) {
	if (typeof params?.sessionId !== "string" || params?.targetInfo?.type !== "iframe") return;
	const item = findSessionItemByTabId(tabId);
	if (!item) return;
	let sessions = childSessionsByTabId.get(tabId);
	if (!sessions) { sessions = new Map(); childSessionsByTabId.set(tabId, sessions); }
	if (sessions.has(params.sessionId)) return;
	item.nextFrameScope = Number.isSafeInteger(item.nextFrameScope) ? item.nextFrameScope + 1 : 1;
	const entry = { sessionId: params.sessionId, targetId: params.targetInfo.targetId, scopeId: `f${item.nextFrameScope}` };
	sessions.set(entry.sessionId, entry);
	const ownerState = [...sessionStates.values()].find((state) => [...state.tabsByName.values()].includes(item));
	const ownerEpoch = ownerState?.epoch;
	const assertChild = () => {
		if (findSessionItemByTabId(tabId) !== item || ownerState?.epoch !== ownerEpoch || childSessionsByTabId.get(tabId)?.get(entry.sessionId) !== entry) throw new Error("child debugger session retired");
	};
	entry.ready = (async () => {
		const chrome = operationChrome(globalThis.chrome, assertChild);
		const debuggee = { tabId, sessionId: entry.sessionId };
		await chrome.debugger.sendCommand(debuggee, "Page.enable");
		await chrome.debugger.sendCommand(debuggee, "Accessibility.enable");
		await enableChildFrameSessions(debuggee, assertChild);
	})();
	entry.ready.catch(() => { if (sessions.get(entry.sessionId) === entry) sessions.delete(entry.sessionId); });
}
export function removeChildSession(tabId, sessionId) {
	const sessions = childSessionsByTabId.get(tabId);
	if (!sessions || typeof sessionId !== "string") return;
	sessions.delete(sessionId);
	if (sessions.size === 0) childSessionsByTabId.delete(tabId);
}
export function rotateChildSessionScope(tabId, sessionId) {
	const entry = childSessionsByTabId.get(tabId)?.get(sessionId);
	const item = findSessionItemByTabId(tabId);
	if (!entry || !item) return;
	item.nextFrameScope = Number.isSafeInteger(item.nextFrameScope) ? item.nextFrameScope + 1 : 1;
	entry.scopeId = `f${item.nextFrameScope}`;
}
/** Agent tabs must not be discarded underneath a running operation. */
export async function protectFromDiscard(chrome, tabId) {
	try {
		const before = await chrome.tabs.get(tabId);
		await chrome.tabs.update(tabId, { autoDiscardable: false });
		return before?.autoDiscardable !== false;
	} catch { return undefined; }
}
export async function releaseDiscardProtection(chrome, item) {
	if (item?.restoreAutoDiscardable === undefined) return;
	try { await chrome.tabs.update(item.tabId, { autoDiscardable: item.restoreAutoDiscardable }); }
	catch { /* tab already gone */ }
}

/**
 * Remove password-manager overlays and re-attach the same tab, exactly once.
 *
 * The tab keeps its name, ownership and document generation. Console/network buffers and
 * the screenshot epoch are invalidated because the DOM changed, and the failed write is
 * never replayed: only the caller decides what happens next.
 */
export async function selfHealForeignOverlayV1(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	let removed;
	try {
		const tree = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Page.getFrameTree"), OVERLAY_HEAL_WAIT_MS);
		const frameId = tree.ok ? tree.value?.frameTree?.frame?.id : undefined;
		if (typeof frameId === "string") {
			const created = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Page.createIsolatedWorld", { frameId, worldName: `rotom-overlay-heal-${Date.now()}` }), OVERLAY_HEAL_WAIT_MS);
			const contextId = created.ok ? created.value?.executionContextId : undefined;
			if (Number.isSafeInteger(contextId)) {
				const cleanup = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Runtime.evaluate", {
					expression: `(${removePasswordManagerOverlaysV1.toString()})(${JSON.stringify([...PASSWORD_MANAGER_EXTENSION_IDS_V1])})`,
					contextId,
					returnByValue: true,
				}), OVERLAY_HEAL_WAIT_MS);
				if (cleanup.ok && Array.isArray(cleanup.value?.result?.value)) removed = cleanup.value.result.value;
			}
		}
	} catch { /* cleanup is best effort; the re-attach below is the part the caller needs */ }
	await settleWithin(chrome.debugger.detach({ tabId: item.tabId }));
	childSessionsByTabId.delete(item.tabId);
	forgetConsoleTabV1(item.tabId);
	invalidateCoordinateObservation(item);
	item.attached = false;
	item.detached = true;
	await attach(item, assertOperation);
	return overlayCleanupRecordV1(removed);
}
