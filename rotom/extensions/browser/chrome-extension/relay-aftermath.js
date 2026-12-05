// Aftermath assembly and popup adoption for one interaction or navigation.
//
// Adoption reuses the ownership path `open` uses: the popup becomes a normal owned tab of
// the same relay session, so every later call reaches it by name instead of by tab id. A
// popup the session may not have (quota, missing lease origin) stays in the browser and is
// only reported: attaching it would grant access nobody approved.
import { aftermathFromSignalsV1, popupOriginV1, popupTabNameV1 } from "./aftermath.js";
import { relayUrl as safeUrl } from "./tab-list-status.js";
import { attach } from "./relay-attach.js";
import { networkCapture, networkEnabledTabIds } from "./relay-capture.js";
import { assertTabQuotaAllowed, itemOriginV1, persistState, placeInSharedAgentGroup, sessionStates } from "./relay-state.js";

const MAX_DOCUMENT_STATUS_ENTRIES_V1 = 200;

/** First Document response observed for `url`, when network metadata capture was on. */
function documentStatusV1(tabId, url) {
	if (!networkEnabledTabIds.has(tabId) || typeof url !== "string" || url.length === 0) return {};
	const entries = networkCapture.read(tabId, { resourceType: "Document", limit: MAX_DOCUMENT_STATUS_ENTRIES_V1 }).entries;
	const matching = entries.filter((entry) => entry.url === url);
	const last = matching[matching.length - 1];
	if (last === undefined) return {};
	const redirects = matching.filter((entry) => entry.redirected === true).length;
	return {
		...(Number.isSafeInteger(last.status) ? { httpStatus: last.status } : {}),
		...(redirects > 0 ? { redirects } : {}),
	};
}

/** Tab ids the relay already owns or is about to own; a popup must never steal one. */
function claimedTabIdsV1() {
	const ids = new Set();
	for (const state of sessionStates.values()) for (const item of state.tabsByName.values()) ids.add(item.tabId);
	return ids;
}

/**
 * Adopt the popups this tab opened, subject to quota and — for a child agent — the
 * lease origins the caller authorized for this action.
 */
export async function adoptSpawnedTabsV1({ state, item, spawnedTabIds, allowedOrigins, assertOperation }) {
	const chrome = operationChromeSafe(assertOperation);
	const newTabs = [];
	const adopted = [];
	const claimed = claimedTabIdsV1();
	for (const tabId of spawnedTabIds) {
		if (!Number.isInteger(tabId) || tabId === item.tabId || claimed.has(tabId)) continue;
		let tab;
		try { tab = await chrome.tabs.get(tabId); }
		catch { continue; }
		let url;
		try { url = safeUrl(tab?.url); }
		catch { continue; }
		const origin = popupOriginV1(url);
		const name = popupTabNameV1(new Set(state.tabsByName.keys()));
		const child = state.agentId !== "main";
		const leaseAllows = !child || (Array.isArray(allowedOrigins) && origin !== undefined && allowedOrigins.includes(origin));
		if (!leaseAllows || name === undefined) {
			newTabs.push({ tabId, url, status: "needs-approval" });
			continue;
		}
		try { assertTabQuotaAllowed(state, itemOriginV1(url)); }
		catch { newTabs.push({ tabId, url, status: "needs-approval" }); continue; }
		claimed.add(tabId);
		state.tabsByName.set(name, { tabId, documentGeneration: 1, url, status: tab.status === "complete" ? "complete" : "loading", ownership: "agent", attached: false, detached: false });
		adopted.push({ name, tabId });
		newTabs.push({ tabId, url, status: "adopted", tabName: name });
	}
	if (adopted.length === 0) return { newTabs, adopted: 0 };
	for (const { name, tabId } of adopted) {
		const tab = await chrome.tabs.get(tabId);
		await placeInSharedAgentGroup(tab, assertOperation);
		await attach(state.tabsByName.get(name), assertOperation);
	}
	if (state.currentTabName === undefined) state.currentTabName = adopted[0].name;
	await persistState();
	return { newTabs, adopted: adopted.length };
}

function operationChromeSafe(assertOperation) {
	assertOperation();
	if (!globalThis.chrome) throw new Error("chrome API unavailable");
	return globalThis.chrome;
}

/**
 * One aftermath record for an action: navigation facts, popups, challenge and errors.
 * The relay never asks the page anything here; every field comes from state it already
 * holds, so a slow page cannot turn the report into an extra timeout.
 */
export async function aftermathForActionV1({ state, item, from, generationChanged, spawnedTabIds, allowedOrigins, challenge, dialog, crashed, assertOperation }) {
	const adoption = await adoptSpawnedTabsV1({ state, item, spawnedTabIds, allowedOrigins, assertOperation });
	const probeTabId = adoption.adopted > 0 ? adoption.newTabs.find((tab) => tab.status === "adopted").tabId : item.tabId;
	return aftermathFromSignalsV1({
		from,
		url: item.url,
		generationChanged,
		...documentStatusV1(probeTabId, item.url),
		...(challenge === undefined ? {} : { challenge }),
		...(dialog === undefined ? {} : { dialog }),
		...(crashed === true ? { crashed: true } : {}),
		newTabs: adoption.newTabs,
	});
}
