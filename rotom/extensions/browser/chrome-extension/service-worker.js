// // MV3 service worker entry: native messaging, request queueing, session locks, Chrome
// // event listeners and startup. Relay behaviour lives in the relay-*.js modules.
import { resetTransferredItemV1 } from "./agent-transfer.js";
import { invalidateCoordinateObservation } from "./coordinate-click.js";
import { createOperationGuard } from "./operation-guard.js";
import { relayOperationDeadlineMs, runWithRelayDeadline } from "./relay-deadline.js";
import { isLockFreeOperationV1, isSessionScopedOperationV1, tabLockKeyV1 } from "./request-locks.js";
import { handleActionClickV1, markBadgeOperationStartV1, setBadgeLinkedV1 } from "./relay-badge.js";
import { responseFramesV1 } from "./response-chunks.js";
import { sessionCleanupPlanV1 } from "./session-cleanup.js";
import { DEFAULT_AGENT_ID } from "./session-principal.js";
import { forgetSpawnedTab } from "./spawned-tabs.js";
import { applyOwnedTabUpdate, retireOwnedTabName } from "./tab-list-status.js";
import { registerChildSession, releaseDiscardProtection, removeChildSession, rotateChildSessionScope } from "./relay-attach.js";
import { dialogLastClosedByTabId, dialogState, dragInterceptionByTabId, forgetConsoleTabV1, recordConsoleEvent, recordNetworkEvent } from "./relay-capture.js";
import { HOST_NAME, MAX_NATIVE_BYTES, NATIVE_RECONNECT_ALARM } from "./relay-limits.js";
import { onDeterminingFilenameV1 } from "./relay-op-observe.js";
import { handleOperation } from "./relay-operations.js";
import { RECORD_INTERVAL_MS, RECORD_MAX_BYTES, RECORD_MAX_FRAMES, RECORD_MAX_MS, recordState, traceState } from "./relay-recording.js";
import { publicError, record, settleWithin } from "./relay-shared.js";
import { allSessionItems, childSessionsByTabId, connectedMainSessionForRoot, createSessionState, focusCoordinator, owned, persistState, restoreState, sessionStates, spawnedTabOpeners, windowOpenGuardsByTabId } from "./relay-state.js";
import { closeOwned } from "./relay-tabs.js";

let nativePort;
let reconnectTimer;
export function post(message) {
	const encoded = JSON.stringify(message);
	if (new TextEncoder().encode(encoded).length > MAX_NATIVE_BYTES) throw new Error("native message too large");
	nativePort?.postMessage(message);
}
// A response that exceeds one native message travels as numbered chunks carrying
// the digest of the whole serialized message; the client reassembles and verifies.
export async function postResponse(message) {
	for (const frame of await responseFramesV1(message)) post(frame);
}

async function detachItemsPreservingState(items) {
	for (const item of items) { childSessionsByTabId.delete(item.tabId); forgetConsoleTabV1(item.tabId); item.attached = false; item.detached = true; }
	await Promise.all(items.map(async (item) => {
		await settleWithin(chrome.debugger.detach({ tabId: item.tabId }));
	}));
	await settleWithin(persistState());
}
async function retireDisconnectedSession(state) {
	if (state.agentId === DEFAULT_AGENT_ID) { await detachAllOwnedPreservingState(state); return; }
	const main = connectedMainSessionForRoot(state.rootSessionId);
	const plan = sessionCleanupPlanV1({
		agentId: state.agentId,
		keepTabs: state.keepTabs === true,
		hasMainAgent: main !== undefined,
		tabs: [...state.tabsByName].map(([name, item]) => ({ name, item })),
		mainTaken: new Set(main?.tabsByName.keys() ?? []),
	});
	for (const { name } of plan.closes) await closeOwned(state, name);
	for (const { name, toName, item } of plan.handBacks) {
		state.tabsByName.delete(name);
		if (state.currentTabName === name) state.currentTabName = undefined;
		// Ownership history and fresh refs, exactly like an explicit transfer.
		item.transferredFrom = state.agentId;
		resetTransferredItemV1(item);
		// Console history belongs to the previous owner's document, not to the receiver.
		forgetConsoleTabV1(item.tabId);
		main.tabsByName.set(toName, item);
	}
	// Whatever stays open is detached and no longer claimed by this session, so the
	// tab becomes discoverable again instead of staying invisible forever.
	const detachItems = [];
	for (const { name } of plan.detaches) {
		const item = state.tabsByName.get(name);
		if (!item) continue;
		state.tabsByName.delete(name);
		if (state.currentTabName === name) state.currentTabName = undefined;
		detachItems.push(item);
	}
	for (const item of detachItems) await releaseDiscardProtection(globalThis.chrome, item);
	await detachItemsPreservingState(detachItems);
	state.keepTabs = false;
	await persistState();
}
async function detachAllOwnedPreservingState(state) { await detachItemsPreservingState([...state.tabsByName.values()]); }
async function resetAfterOperationTimeout(state, operation, targetItem) {
	// A human wait that ran out is not a broken tab: tear nothing down, the card is gone and
	// the next call re-attaches on demand.
	if (operation === "request_human") return;
	if ((operation === "interact" || operation === "recover") && targetItem) {
		await detachItemsPreservingState([targetItem]);
		return;
	}
	await detachAllOwnedPreservingState(state);
}
async function handleOperationWithDeadline(state, operation, payload, expectedEpoch, scopeKey) {
	let targetItem;
	if (operation === "interact" || operation === "recover") {
		try { targetItem = owned(state, payload.tabName).item; } catch { /* handleOperation returns the authoritative error */ }
	}
	const operationGuard = createOperationGuard(state, expectedEpoch, scopeKey);
	const operationPromise = handleOperation(state, operation, payload, expectedEpoch, operationGuard.assert);
	const onTimeout = async () => {
		operationGuard.invalidate();
		await resetAfterOperationTimeout(state, operation, targetItem);
	};
	try { return await runWithRelayDeadline(operation, operationPromise, onTimeout, relayOperationDeadlineMs(operation, payload)); }
	finally { operationGuard.invalidate(); } // Retire bounded readback continuations even on success.
}
async function handleRequest(message, state, scopeKey) {
	if (message.operation === "hello") {
		if (state.generation && state.generation !== message.generation) {
			state.epoch += 1;
			await detachAllOwnedPreservingState(state);
		}
		state.generation = message.generation;
		await persistState();
	} else if (state.generation !== message.generation) {
		post({ schemaVersion: 1, kind: "response", id: message.id, sessionId: message.sessionId, generation: message.generation, ok: false, error: "session binding invalid" });
		return;
	}
	try {
		const expectedEpoch = state.epoch;
		const result = await handleOperationWithDeadline(state, message.operation, message.payload, expectedEpoch, scopeKey);
		if (state.epoch !== expectedEpoch || state.generation !== message.generation) throw new Error("session binding changed during operation");
		await postResponse({ schemaVersion: 1, kind: "response", id: message.id, sessionId: message.sessionId, generation: message.generation, ok: true, result });
	} catch (error) {
		post({ schemaVersion: 1, kind: "response", id: message.id, sessionId: message.sessionId, generation: message.generation, ok: false, error: publicError(error) });
	}
}
function runRelayRequest(state, message) {
	// The badge answers "is it working" before any tool result reaches the model.
	const finish = markBadgeOperationStartV1();
	if (isSessionScopedOperationV1(message.operation)) return state.lock.write(() => handleRequest(message, state, "session")).catch(() => undefined).finally(finish);
	// A human wait may last minutes: it takes its own tab's lock but never the session lock,
	// so the rest of the session keeps working while somebody walks back to the keyboard.
	if (isLockFreeOperationV1(message.operation, message.payload)) {
		const scopeKey = `tab:${tabLockKeyV1(message.payload, state.currentTabName)}`;
		return state.tabLocks.run(scopeKey, () => handleRequest(message, state, scopeKey)).catch(() => undefined).finally(finish);
	}
	return state.lock.read(() => {
		// The lock scope doubles as the operation revision scope: concurrent reads of
		// different tabs must not retire each other.
		const scopeKey = `tab:${tabLockKeyV1(message.payload, state.currentTabName)}`;
		return state.tabLocks.run(scopeKey, () => handleRequest(message, state, scopeKey));
	}).catch(() => undefined).finally(finish);
}
function queueRelayRequest(message) {
	if (!record(message) || message.schemaVersion !== 1 || message.kind !== "request" || typeof message.id !== "string" || typeof message.sessionId !== "string" || typeof message.generation !== "string" || typeof message.operation !== "string") return;
	let state = sessionStates.get(message.sessionId);
	if (!state) { state = createSessionState(message.sessionId); sessionStates.set(state.sessionId, state); }
	void runRelayRequest(state, message);
}
function clearReconnectSchedule() {
	if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
	void chrome.alarms.clear(NATIVE_RECONNECT_ALARM).catch(() => undefined);
}
function queueRelaySessionCleanup(sessionId, generation) {
	const state = sessionStates.get(sessionId);
	if (!state) return;
	const preInvalidated = state.generation === generation;
	if (preInvalidated) { state.epoch += 1; state.generation = undefined; }
	// Structural: it changes what the session owns, so it queues behind in-flight
	// tab operations and blocks the ones that would race with the detach.
	void state.lock.write(async () => {
		if (state.generation === generation) { state.epoch += 1; state.generation = undefined; }
		else if (!preInvalidated || state.generation !== undefined) return;
		await retireDisconnectedSession(state);
	}).catch(() => undefined);
}
function queueAllRelaySessionCleanup() {
	for (const state of sessionStates.values()) if (state.generation) queueRelaySessionCleanup(state.sessionId, state.generation);
}
function connectNative() {
	if (nativePort) return;
	try { nativePort = chrome.runtime.connectNative(HOST_NAME); }
	catch { scheduleReconnect(); return; }
	clearReconnectSchedule();
	nativePort.onMessage.addListener((message) => {
		if (message?.kind === "control" && message.operation === "client-disconnected" && typeof message.sessionId === "string" && typeof message.generation === "string") {
			queueRelaySessionCleanup(message.sessionId, message.generation);
			return;
		}
		queueRelayRequest(message);
	});
	setBadgeLinkedV1(true);
	nativePort.onDisconnect.addListener(() => {
		void chrome.runtime.lastError;
		nativePort = undefined;
		setBadgeLinkedV1(false);
		queueAllRelaySessionCleanup();
		scheduleReconnect();
	});
}
function scheduleReconnect() {
	if (!reconnectTimer) reconnectTimer = setTimeout(() => { reconnectTimer = undefined; connectNative(); }, 2_000);
	void chrome.alarms.create(NATIVE_RECONNECT_ALARM, { delayInMinutes: 0.5 }).catch(() => undefined);
}

chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === NATIVE_RECONNECT_ALARM) connectNative(); });
// These two listeners are the only source of "user focus"; agent-caused changes are
// filtered out by the activity window above.
chrome.tabs.onActivated.addListener((info) => { focusCoordinator.recordActivation({ tabId: info?.tabId, windowId: info?.windowId }); });
chrome.windows.onFocusChanged.addListener((windowId) => { focusCoordinator.recordWindowFocus(windowId); });
chrome.tabs.onRemoved.addListener((tabId) => {
	childSessionsByTabId.delete(tabId);
	forgetConsoleTabV1(tabId);
	forgetSpawnedTab(spawnedTabOpeners, tabId);
	for (const state of sessionStates.values()) for (const [name, item] of state.tabsByName) if (item.tabId === tabId) {
		state.tabsByName.delete(name);
		retireOwnedTabName(state.retiredTabNames, name, "Chrome closed the tab (user, page script or browser)");
		if (state.currentTabName === name) state.currentTabName = undefined;
	}
	void persistState();
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
	for (const item of allSessionItems()) {
		if (item.tabId !== tabId) continue;
		if (applyOwnedTabUpdate(item, changeInfo)) invalidateCoordinateObservation(item);
	}
	void persistState();
});
// One trace at a time for the whole browser: Chrome's tracing is a browser-wide session,
// so two agents asking for overlapping traces would silently mix their events.
chrome.debugger.onEvent.addListener((source, method, params) => {
	if (!Number.isInteger(source.tabId)) return;
	if (method === "Page.screencastFrame") {
		const state = recordState;
		if (Number.isInteger(state.tabId)) state.seen += 1;
		if (state.tabId === source.tabId && state.stopped !== true) {
			// Chrome stops sending frames until the previous one is acknowledged, so the ack
			// stays unconditional; the 2 fps pacing is enforced by which frames we keep.
			globalThis.chrome.debugger.sendCommand(source, "Page.screencastFrameAck", { sessionId: params?.sessionId }).catch(() => undefined);
			const now = Date.now();
			const elapsed = now - state.startedAt;
			const data = typeof params?.data === "string" ? params.data : "";
			if (elapsed > RECORD_MAX_MS) { state.truncated = true; return; }
			if (data.length === 0 || now - state.lastSavedAt < RECORD_INTERVAL_MS) return;
			const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
			const bytes = data.length / 4 * 3 - padding;
			if (state.frames.length >= RECORD_MAX_FRAMES || state.bytes + bytes > RECORD_MAX_BYTES) { state.truncated = true; return; }
			state.frames.push({ data, atMs: elapsed });
			state.bytes += bytes;
			state.lastSavedAt = now;
		}
	}
	if (method === "Tracing.tracingComplete") {
		if (traceState.tabId === source.tabId && traceState.complete !== undefined) {
			traceState.stream = typeof params?.stream === "string" ? params.stream : undefined;
			traceState.complete(params);
			traceState.complete = undefined;
		}
	}
	if (method === "Page.windowOpen") {
		const guard = windowOpenGuardsByTabId.get(source.tabId);
		if (guard) guard.signals.push({ timestamp: Date.now(), url: typeof params?.url === "string" ? params.url : "", used: false });
	}
	if (method === "Runtime.consoleAPICalled" || method === "Runtime.exceptionThrown" || method === "Log.entryAdded") recordConsoleEvent(source.tabId, method, params);
	if (method === "Input.dragIntercepted") {
		const slot = dragInterceptionByTabId.get(source.tabId);
		if (slot && params?.data !== undefined) slot.data = params.data;
	}
	if (method === "Network.requestWillBeSent" || method === "Network.responseReceived" || method === "Network.loadingFinished" || method === "Network.loadingFailed") recordNetworkEvent(source.tabId, method, params);
	if (method === "Page.javascriptDialogOpening") dialogState.opened(source.tabId, params);
	if (method === "Page.javascriptDialogClosed") {
		const closed = dialogState.closed(source.tabId);
		if (closed) dialogLastClosedByTabId.set(source.tabId, { ...closed, accepted: params?.result === true, userInput: typeof params?.userInput === "string" ? params.userInput : "" });
	}
	if (method === "Target.attachedToTarget") registerChildSession(source.tabId, params);
	if (method === "Target.detachedFromTarget") removeChildSession(source.tabId, params?.sessionId);
	if (method === "Page.frameNavigated" && typeof source.sessionId === "string") rotateChildSessionScope(source.tabId, source.sessionId);
});
chrome.debugger.onDetach.addListener((source) => {
	if (!Number.isInteger(source.tabId)) return;
	childSessionsByTabId.delete(source.tabId);
	for (const item of allSessionItems()) if (item.tabId === source.tabId) { item.detached = true; item.attached = false; invalidateCoordinateObservation(item); }
});
// Downloads refused because the child lease has no `allow.download`. Memory-only: the
// refusal is a signal for the current session, not a history to resurrect.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
	if (!item || item.byExtensionId === chrome.runtime.id) return false;
	// Must answer synchronously; the async work below resolves before Chrome gives up.
	void onDeterminingFilenameV1(item, suggest);
	return true;
});
chrome.runtime.onStartup.addListener(connectNative);
chrome.runtime.onInstalled.addListener(connectNative);
chrome.action.onClicked.addListener(() => { void handleActionClickV1({ connect: connectNative }); });

async function startRelay() {
	try { await restoreState(); }
	catch { /* invalid or unavailable session state starts from an empty relay */ }
	connectNative();
}

void startRelay();
