// Toolbar badge and the one-click lend/reclaim behind it.
//
// Lending is adoption with a person as the trigger: the same quota, the same group placement,
// the same rollback on failure. That reuse is the point — a second path that claimed a tab
// would eventually disagree with the first about ownership.
import { badgeStateV1, clickOutcomeTitleV1, lendRefusalV1 } from "./action-badge.js";
import { adoptSpawnedTabsV1 } from "./relay-aftermath.js";
import { releaseDiscardProtection } from "./relay-attach.js";
import { persistState, sessionStates, tabReservations } from "./relay-state.js";
import { BADGE_TITLE_V1 } from "./action-badge.js";
import { cancelPendingWaitV1, pendingWaitTabIdsV1, setPendingWaitListenerV1 } from "./wait-registry.js";

let linked = false;
let running = 0;

export function setBadgeLinkedV1(value) {
	linked = value === true;
	syncBadgeV1();
}

/** Every dispatched relay request counts: the badge says `RUN` while any of them is in flight. */
export function markBadgeOperationStartV1() {
	running += 1;
	syncBadgeV1();
	return () => {
		running = Math.max(0, running - 1);
		syncBadgeV1();
	};
}

export function badgeSnapshotV1() {
	return badgeStateV1({ linked, running: running > 0, waiting: pendingWaitTabIdsV1().length > 0 });
}

/** Draw the badge. A missing `chrome.action` (tests, older extension) is not an error. */
export function syncBadgeV1(titleOverride) {
	const action = globalThis.chrome?.action;
	if (action === undefined) return;
	const state = badgeSnapshotV1();
	const text = state?.text ?? "";
	const title = typeof titleOverride === "string" ? titleOverride : (state?.title ?? BADGE_TITLE_V1.unlinked);
	try {
		void action.setBadgeText({ text });
		if (state !== undefined) void action.setBadgeBackgroundColor({ color: state.color });
		void action.setTitle({ title });
	}
	catch { /* the badge is a hint; it must never break a relay call */ }
}

setPendingWaitListenerV1(() => syncBadgeV1());

function findOwnedEntryV1(state, tabId) {
	for (const [name, item] of state.tabsByName) if (item.tabId === tabId) return { name, item };
	return undefined;
}

/** The session a click acts on: the caller's active main session, else any live main one. */
export function activeMainSessionV1(preferredSessionId) {
	if (typeof preferredSessionId === "string") {
		const preferred = sessionStates.get(preferredSessionId);
		if (preferred !== undefined && preferred.agentId === "main") return preferred;
	}
	for (const state of sessionStates.values()) if (state.agentId === "main") return state;
	return undefined;
}

/** Hand the user's tab to the session as `claimed` so cleanup never closes it or moves its group. */
export async function lendTabV1({ state, tabId, url }) {
	const refused = lendRefusalV1(url);
	if (refused !== undefined) return { ok: false, action: "lend", reason: refused };
	const adopted = await adoptSpawnedTabsV1({
		state,
		item: { tabId: -1 },
		spawnedTabIds: [tabId],
		allowedOrigins: undefined,
		assertOperation: () => undefined,
		ownership: "claimed",
		namePrefix: "lent",
		placeInGroup: false,
	});
	const first = Array.isArray(adopted?.newTabs) ? adopted.newTabs[0] : undefined;
	if (first?.status === "adopted" && typeof first.tabName === "string") return { ok: true, action: "lend", tabName: first.tabName };
	return { ok: false, action: "lend", reason: first?.reason ?? "adopt-failed" };
}

/**
 * Take the tab back. The wait stops first: a person reclaiming a tab has decided the agent
 * should not act on it, so an answer that arrives afterwards is worthless.
 */
export async function reclaimTabV1({ state, tabId }) {
	const owned = findOwnedEntryV1(state, tabId);
	if (owned === undefined) return { ok: false, action: "reclaim", reason: "not-owned" };
	cancelPendingWaitV1(tabId);
	state.tabsByName.delete(owned.name);
	if (state.currentTabName === owned.name) state.currentTabName = state.tabsByName.keys().next().value;
	tabReservations.delete(tabId);
	const chrome = globalThis.chrome;
	try { await chrome.debugger.detach({ tabId }); }
	catch { /* an un-attached tab is already free */ }
	try { await releaseDiscardProtection(chrome, owned.item); }
	catch { /* discard protection is a courtesy, not ownership */ }
	// Only ungroup agent-owned tabs: a user-lent (`claimed`) tab stays in whatever tab group
	// the user arranged for themselves.
	if (owned.item.ownership === "agent") {
		try { await chrome.tabs.ungroup([tabId]); }
		catch { /* grouping is best effort, as it is on the way in */ }
	}
	await persistState().catch(() => undefined);
	return { ok: true, action: "reclaim", tabName: owned.name };
}

/**
 * One click on the toolbar icon. Unlinked: connect. Linked: lend the current tab, or take it
 * back if this session already holds it. The outcome is shown as the icon title, because the
 * click has no other way to answer.
 */
export async function handleActionClickV1({ connect, sessionId } = {}) {
	const chrome = globalThis.chrome;
	if (linked === false) {
		if (typeof connect === "function") connect();
		syncBadgeV1(clickOutcomeTitleV1({ ok: true, action: "connect" }));
		return { ok: true, action: "connect" };
	}
	let outcome;
	try {
		const state = activeMainSessionV1(sessionId);
		if (state === undefined) outcome = { ok: false, action: "lend", reason: "no-active-tab" };
		else {
			const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
			const tab = Array.isArray(tabs) ? tabs[0] : undefined;
			if (tab === undefined || !Number.isInteger(tab.id)) outcome = { ok: false, action: "lend", reason: "no-active-tab" };
			else if (findOwnedEntryV1(state, tab.id) !== undefined) outcome = await reclaimTabV1({ state, tabId: tab.id });
			else outcome = await lendTabV1({ state, tabId: tab.id, url: tab.url });
		}
	}
	catch { outcome = { ok: false, action: "lend", reason: "adopt-failed" }; }
	// Pass the outcome title into syncBadgeV1 so the badge refresh does not immediately
	// overwrite the click feedback with the generic connected title.
	syncBadgeV1(clickOutcomeTitleV1(outcome));
	return outcome;
}