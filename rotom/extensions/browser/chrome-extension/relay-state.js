// // Session ownership state: the per-session tab map, quotas, the merged storage
// // writer and the restart restore path. Only this module owns those maps.
import { createFocusCoordinator } from "./focus-coordinator.js";
import { operationChrome } from "./operation-chrome.js";
import { createSessionLockV1, createTabLocksV1 } from "./request-locks.js";
import { LEGACY_SESSION_STATE_KEY_V1, LEGACY_SESSION_STATE_KEY_V2, createMergedSessionWriter, isSessionStateKeyV3, legacyV1Sessions, legacyV2Sessions, serializeSessionStateV3, sessionStateKeyV3 } from "./session-persistence.js";
import { DEFAULT_AGENT_ID, restoredSessionPrincipal } from "./session-principal.js";
import { placeAgentTabsInSharedGroup } from "./shared-tab-group.js";
import { isMissingChromeTabError, ownedTabNotFoundError, relayUrl as safeUrl, retireOwnedTabName } from "./tab-list-status.js";
import { DEFAULT_BROWSER_TAB_QUOTAS_V1, browserTabQuotaViolationsV1, checkBrowserTabQuotasV1 } from "./tab-quotas.js";
/**
 * Per-tab in-flight operation refcount. Human cards and demonstrations hold one, so
 * reclaiming an idle tab can never close a tab whose operation is still active.
 */
export const activeTabOperations = new Map();
export function beginTabOperation(tabId) {
	if (!Number.isInteger(tabId) || tabId < 0) return () => undefined;
	activeTabOperations.set(tabId, (activeTabOperations.get(tabId) ?? 0) + 1);
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		const next = (activeTabOperations.get(tabId) ?? 0) - 1;
		if (next > 0) activeTabOperations.set(tabId, next);
		else activeTabOperations.delete(tabId);
	};
}
export function touchItem(item) {
	if (item && typeof item === "object") item.lastUsedAt = Date.now();
}
import { record, safeName, safeString } from "./relay-shared.js";

export const sessionStates = new Map();
/** Serializes tab-group placement so two sessions cannot interleave a group create. */
export let tabGroupChain = Promise.resolve();
export const childSessionsByTabId = new Map();
export const tabReservations = new Set();
export const windowOpenGuardsByTabId = new Map();
export const spawnedTabOpeners = new Map();
// One user-focus record for the whole browser: several agents restore to the same
// place instead of each remembering its own pre-action focus.
export const focusCoordinator = createFocusCoordinator({
	updateTab: async (tabId) => globalThis.chrome.tabs.update(tabId, { active: true }),
	updateWindow: async (windowId) => globalThis.chrome.windows.update(windowId, { focused: true }),
	windowIdOf: async (windowId) => {
		const tabs = await globalThis.chrome.tabs.query(Number.isInteger(windowId) ? { active: true, windowId } : { active: true, lastFocusedWindow: true });
		const tab = tabs?.find((candidate) => candidate.active === true) ?? tabs?.[0];
		if (!Number.isInteger(tab?.id)) return undefined;
		const window = Number.isInteger(tab.windowId) ? await globalThis.chrome.windows.get(tab.windowId).catch(() => undefined) : undefined;
		return { tabId: tab.id, windowId: tab.windowId, focused: window?.focused === true };
	},
});

export function createSessionState(sessionId) {
	const id = safeString(sessionId, "sessionId", 512);
	return { sessionId: id, agentId: DEFAULT_AGENT_ID, rootSessionId: id, leaseToken: undefined, tabQuotas: { ...DEFAULT_BROWSER_TAB_QUOTAS_V1 }, generation: undefined, epoch: 0, operationRevisions: new Map(), currentTabName: undefined, tabsByName: new Map(), retiredTabNames: new Map(), lock: createSessionLockV1(), tabLocks: createTabLocksV1() };
}
export function allSessionItems() {
	return [...sessionStates.values()].flatMap((state) => [...state.tabsByName.values()]);
}
export function findSessionItemByTabId(tabId) {
	for (const state of sessionStates.values()) for (const item of state.tabsByName.values()) if (item.tabId === tabId) return item;
}
export function sessionOwnsTabId(state, tabId) {
	for (const item of state.tabsByName.values()) if (item.tabId === tabId) return true;
	return false;
}
export function sessionOwningTabId(tabId) {
	for (const state of sessionStates.values()) if (sessionOwnsTabId(state, tabId)) return state;
}
export function connectedMainSessionForRoot(rootSessionId) {
	for (const state of sessionStates.values()) if (state.rootSessionId === rootSessionId && state.agentId === DEFAULT_AGENT_ID && state.generation !== undefined) return state;
}
/**
 * Agent tabs, counted globally the way the quotas define them: a tab the agent opened
 * itself counts, a claimed user tab belongs to the user and does not.
 */
export function agentTabCountsV1(state, origin, excludedNames) {
	let ownTabs = 0;
	let globalTabs = 0;
	let originTabs = 0;
	for (const owner of sessionStates.values()) {
		for (const [name, item] of owner.tabsByName) {
			if (owner === state && excludedNames?.has(name)) continue;
			if (item.ownership !== "agent") continue;
			globalTabs += 1;
			if (owner === state) ownTabs += 1;
			if (origin !== undefined && itemOriginV1(item.url) === origin) originTabs += 1;
		}
	}
	const connected = [...sessionStates.values()].filter((candidate) => candidate.generation !== undefined);
	return { ownTabs, globalTabs, originTabs, agents: connected.length, agentIndex: connected.indexOf(state) };
}
export function itemOriginV1(url) {
	try { return new URL(url).origin; } catch { return undefined; }
}
/** Current quota decision for an `open`/`claim`, without side effects. */
export function tabQuotaDecisionV1(state, origin, excludedNames) {
	const counts = agentTabCountsV1(state, origin, excludedNames);
	return checkBrowserTabQuotasV1({ quotas: state.tabQuotas ?? DEFAULT_BROWSER_TAB_QUOTAS_V1, origin, ...counts });
}
/** Every quota dimension currently exceeded for an `open`/`claim` pre-check. */
export function tabQuotaViolationsV1(state, origin) {
	const counts = agentTabCountsV1(state, origin);
	return browserTabQuotaViolationsV1({ quotas: state.tabQuotas ?? DEFAULT_BROWSER_TAB_QUOTAS_V1, origin, ...counts });
}
/** Refuse an over-quota `open`/`claim` before touching Chrome; never queue it. */
export function assertTabQuotaAllowed(state, origin, excludedNames) {
	const decision = tabQuotaDecisionV1(state, origin, excludedNames);
	if (!decision.ok) throw new Error(decision.message);
}

export async function placeInSharedAgentGroup(tab, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const pending = tabGroupChain.catch(() => undefined).then(() => placeAgentTabsInSharedGroup({
		createdTab: tab,
		items: [...sessionStates.values()].flatMap((state) => [...state.tabsByName.values()].map((item) => ({ ...item, agentId: state.agentId }))),
		queryTabs: (query) => chrome.tabs.query(query),
		groupTabs: (options) => chrome.tabs.group(options),
		updateGroup: (groupId, options) => chrome.tabGroups.update(groupId, options),
	}));
	tabGroupChain = pending.catch(() => undefined);
	await pending;
}
// One storage key per session, coalesced for a short window and diffed against the
// last write, so a burst of operations touches one key once and idle sessions are
// never rewritten.
export const sessionWriter = createMergedSessionWriter({
	entries: () => new Map([...sessionStates.values()].map((state) => [sessionStateKeyV3(state.sessionId), serializeSessionStateV3(state)])),
	write: (payload) => chrome.storage.session.set(payload),
	remove: (keys) => chrome.storage.session.remove(keys),
});
export function persistState() { return sessionWriter.schedule(); }
export async function restoreState() {
	const storedValues = (await chrome.storage.session.get(null)) ?? {};
	const storedSessions = [];
	for (const [key, value] of Object.entries(storedValues)) if (isSessionStateKeyV3(key) && record(value)) storedSessions.push(value);
	const knownSessionIds = new Set(storedSessions.map((stored) => stored.sessionId));
	// Legacy documents are migrated key by key, then removed so the next start is V3 only.
	const migrated = [...legacyV2Sessions(storedValues[LEGACY_SESSION_STATE_KEY_V2]), ...legacyV1Sessions(storedValues[LEGACY_SESSION_STATE_KEY_V1])]
		.filter((stored) => !knownSessionIds.has(stored.sessionId));
	storedSessions.push(...migrated);
	let targets = [];
	try {
		const resolvedTargets = await chrome.debugger.getTargets();
		if (Array.isArray(resolvedTargets)) targets = resolvedTargets;
	} catch { /* indeterminate target discovery restores cached ownership as detached */ }
	const seenTabIds = new Set();
	for (const stored of storedSessions) {
		if (!record(stored) || typeof stored.sessionId !== "string" || !Array.isArray(stored.tabs)) continue;
		let state;
		try { state = createSessionState(stored.sessionId); } catch { continue; }
		state.currentTabName = typeof stored.currentTabName === "string" ? stored.currentTabName : undefined;
		state.keepTabs = stored.keepTabs === true;
		Object.assign(state, restoredSessionPrincipal(stored, state.sessionId));
		for (const candidate of stored.tabs) {
			if (!record(candidate) || !Number.isInteger(candidate.tabId) || typeof candidate.targetId !== "string" || seenTabIds.has(candidate.tabId)) continue;
			let name; let cachedUrl;
			try { name = safeName(candidate.name); } catch { continue; }
			try { cachedUrl = safeUrl(candidate.url); }
			catch { retireOwnedTabName(state.retiredTabNames, name, "dropped on extension restart because its saved URL is unsupported"); continue; }
			let tab;
			try { tab = await chrome.tabs.get(candidate.tabId); }
			catch (error) { if (isMissingChromeTabError(error)) { retireOwnedTabName(state.retiredTabNames, name, "its Chrome tab was gone when the extension restarted"); continue; } }
			const target = targets.find((item) => item.tabId === candidate.tabId && item.id === candidate.targetId && item.type === "page");
			let actualUrl;
			if (target && typeof target.url === "string") try { actualUrl = safeUrl(target.url); } catch { /* unsupported navigation remains detached */ }
			state.tabsByName.set(name, {
				tabId: candidate.tabId,
				targetId: candidate.targetId,
				documentGeneration: Number.isInteger(candidate.documentGeneration) && candidate.documentGeneration > 0 ? candidate.documentGeneration : 1,
				url: actualUrl ?? cachedUrl,
				status: tab?.status === "complete" ? "complete" : tab?.status === "loading" ? "loading" : candidate.status === "complete" ? "complete" : "loading",
				ownership: candidate.ownership === "claimed" ? "claimed" : "agent",
				...(typeof candidate.restoreAutoDiscardable === "boolean" ? { restoreAutoDiscardable: candidate.restoreAutoDiscardable } : {}),
				attached: false,
				detached: true,
			});
			seenTabIds.add(candidate.tabId);
		}
		if (state.currentTabName && !state.tabsByName.has(state.currentTabName)) state.currentTabName = undefined;
		sessionStates.set(state.sessionId, state);
	}
	await sessionWriter.flushNow();
	if (storedValues[LEGACY_SESSION_STATE_KEY_V2] !== undefined || storedValues[LEGACY_SESSION_STATE_KEY_V1] !== undefined) {
		await chrome.storage.session.remove([LEGACY_SESSION_STATE_KEY_V2, LEGACY_SESSION_STATE_KEY_V1]);
	}
}

// Best-effort: a tab that Chrome froze or discarded is moved back to "active" on
// every attach. Failing here is a diagnostic, never an operation failure.

export function owned(state, nameValue) {
	const name = nameValue === undefined ? state.currentTabName : safeName(nameValue);
	if (!name) throw new Error("no current owned tab");
	const item = state.tabsByName.get(name);
	if (!item) throw ownedTabNotFoundError(state.retiredTabNames, name);
	return { name, item };
}
