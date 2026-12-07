// Aftermath assembly and popup adoption for one interaction or navigation.
//
// Adoption reuses the ownership path `open` uses: the popup becomes a normal owned tab of
// the same relay session, so every later call reaches it by name instead of by tab id. A
// popup the session may not have (quota, missing lease origin) stays in the browser and is
// only reported: attaching it would grant access nobody approved.
//
// Two rules make this safe to run inside an interaction that already succeeded:
//   1. nothing here may throw. A popup that cannot be adopted is reported as such; it must
//      never turn a completed write into `unknown`.
//   2. state mutation is serialized. `interact` holds the session lock for *reading*, so two
//      interactions on different tabs may adopt at the same time; name allocation, the quota
//      check and the map insert have to happen as one critical section.
import { aftermathFromSignalsV1, documentStatusFromEntriesV1, popupTabNameV1 } from "./aftermath.js";
import { relayUrl as safeUrl } from "./tab-list-status.js";
import { attach, protectFromDiscard, releaseDiscardProtection } from "./relay-attach.js";
import { networkCapture, networkEnabledTabIds } from "./relay-capture.js";
import { assertTabQuotaAllowed, itemOriginV1, persistState, placeInSharedAgentGroup, sessionStates, tabReservations } from "./relay-state.js";

const MAX_DOCUMENT_STATUS_ENTRIES_V1 = 200;

/** One adoption critical section at a time, across every session in this worker. */
let adoptionChain = Promise.resolve();

function documentStatusV1(tabId, url) {
	if (!networkEnabledTabIds.has(tabId) || typeof url !== "string" || url.length === 0) return {};
	// Always the acting tab's own buffer: a popup has its own network log, and asking it
	// about the opener's URL would find nothing.
	const entries = networkCapture.read(tabId, { resourceType: "Document", limit: MAX_DOCUMENT_STATUS_ENTRIES_V1 }).entries;
	return documentStatusFromEntriesV1(entries, url);
}

/** Tab ids the relay already owns, is about to own, or is adopting right now. */
function claimedTabIdsV1() {
	const ids = new Set(tabReservations);
	for (const state of sessionStates.values()) for (const item of state.tabsByName.values()) ids.add(item.tabId);
	return ids;
}

/**
 * Adopt the popups this tab opened: subject to quota and — for a child agent — the lease
 * origins the caller authorized for this action. Never throws.
 */
export async function adoptSpawnedTabsV1(options) {
	const run = adoptionChain.catch(() => undefined).then(() => adoptInner(options));
	adoptionChain = run.catch(() => undefined);
	return run;
}

async function adoptInner({ state, item, spawnedTabIds, allowedOrigins, assertOperation, ownership = "agent", namePrefix = "popup", placeInGroup = true }) {
	const newTabs = [];
	const adopted = [];
	try {
		assertOperation();
		if (typeof globalThis.chrome === "undefined") return { newTabs, adopted: 0 };
		const chrome = globalThis.chrome;
		const claimed = claimedTabIdsV1();
		const child = state.agentId !== "main";
		const leaseOrigins = Array.isArray(allowedOrigins) ? allowedOrigins : undefined;
		for (const tabId of spawnedTabIds) {
			if (!Number.isInteger(tabId) || tabId === item.tabId || tabId < 0 || claimed.has(tabId)) continue;
			const tab = await chrome.tabs.get(tabId).catch(() => undefined);
			if (tab === undefined) continue;
			let url;
			try { url = safeUrl(tab.url); }
			catch { continue; }
			const origin = itemOriginV1(url);
			const name = popupTabNameV1(new Set(state.tabsByName.keys()), namePrefix);
			if (name === undefined) {
				newTabs.push({ tabId, url, status: "needs-approval", reason: "name-exhausted" });
				continue;
			}
			// A child agent may only reach what its lease already covers; the refusal names the
			// origin so the caller can ask for it instead of guessing.
			if (child && (leaseOrigins === undefined || origin === undefined || !leaseOrigins.includes(origin))) {
				newTabs.push({ tabId, url, status: "needs-approval", reason: "lease" });
				continue;
			}
			try { assertTabQuotaAllowed(state, origin); }
			catch {
				newTabs.push({ tabId, url, status: "needs-approval", reason: "quota" });
				continue;
			}
			claimed.add(tabId);
			// Reserve before the tab enters the map so a concurrent `discover` cannot offer it
			// and a concurrent adopt cannot pick the same id.
			tabReservations.add(tabId);
			const entry = {
				tabId,
				documentGeneration: 1,
				url,
				status: tab.status === "complete" ? "complete" : "loading",
				ownership: ownership === "claimed" ? "claimed" : "agent",
				attached: false,
				detached: false,
				restoreAutoDiscardable: await protectFromDiscard(chrome, tabId),
			};
			state.tabsByName.set(name, entry);
			const failure = await prepareAdoptedTabV1(chrome, entry, assertOperation, placeInGroup);
			if (failure !== undefined) {
				// Roll back to exactly the state before this popup: the tab keeps running under
				// the user's control, it is just not ours.
				state.tabsByName.delete(name);
				tabReservations.delete(tabId);
				await releaseDiscardProtection(chrome, entry);
				newTabs.push({ tabId, url, status: "adoption-failed", reason: failure });
				continue;
			}
			tabReservations.delete(tabId);
			adopted.push({ name, tabId });
			newTabs.push({ tabId, url, status: "adopted", tabName: name });
		}
		if (adopted.length > 0) {
			if (state.currentTabName === undefined) state.currentTabName = adopted[0].name;
			await persistState().catch(() => undefined);
		}
	} catch {
		// A cancelled or failed adoption must not surface as a failed interaction: the popups
		// already registered above stay registered, and nothing claims to be adopted.
		return { newTabs, adopted: adopted.length };
	}
	return { newTabs, adopted: adopted.length };
}

/** Group (when agent-owned) and attach one adopted tab; returns the failure reason, or undefined on success. */
async function prepareAdoptedTabV1(chrome, entry, assertOperation, placeInGroup = true) {
	if (placeInGroup) {
		try {
			const tab = await chrome.tabs.get(entry.tabId);
			assertOperation();
			await placeInSharedAgentGroup(tab, assertOperation);
		}
		catch { return "group-failed"; }
	}
	try {
		await attach(entry, assertOperation);
	}
	catch { return "attach-failed"; }
	return undefined;
}

/**
 * One aftermath record for an action: navigation facts, popups, challenge and errors.
 * The relay never asks the page anything here; every field comes from state it already
 * holds, so a slow page cannot turn the report into an extra timeout.
 */
export async function aftermathForActionV1({ state, item, from, generationChanged, spawnedTabIds, allowedOrigins, challenge, dialog, crashed, assertOperation }) {
	const adoption = await adoptSpawnedTabsV1({ state, item, spawnedTabIds, allowedOrigins, assertOperation });
	return aftermathFromSignalsV1({
		from,
		url: item.url,
		generationChanged,
		...documentStatusV1(item.tabId, item.url),
		...(challenge === undefined ? {} : { challenge }),
		...(dialog === undefined ? {} : { dialog }),
		...(crashed === true ? { crashed: true } : {}),
		newTabs: adoption.newTabs,
	});
}
