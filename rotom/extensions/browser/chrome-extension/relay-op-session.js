// // Tab lifecycle operations: hello, open, discover, claim, transfer, tabs, switch,
// // wait, navigate, close, handoff and recover.
import { resetTransferredItemV1, transferTargetSessionV1, transferredTabNameV1 } from "./agent-transfer.js";
import { operationChrome } from "./operation-chrome.js";
import { sessionPrincipalFromHello, sessionPrincipalValue } from "./session-principal.js";
import { recordedOpenerTabId } from "./spawned-tabs.js";
import { collectListedOwnedTabs, isMissingChromeTabError, relayUrl as safeUrl, reportableRelayUrl } from "./tab-list-status.js";
import { DEFAULT_BROWSER_TAB_QUOTAS_V1, reclaimableQuotaLimitV1, sanitizeBrowserTabQuotasV1 } from "./tab-quotas.js";
import { aftermathForActionV1 } from "./relay-aftermath.js";
import { attach, protectFromDiscard, releaseDiscardProtection } from "./relay-attach.js";
import { dialogState, enableNetworkCapture, forgetConsoleTabV1 } from "./relay-capture.js";
import { challengeAfterDocumentChangeV1 } from "./relay-challenge.js";
import { navigateOwned } from "./relay-navigate.js";
import { observation } from "./relay-observation.js";
import { recordState, traceState } from "./relay-recording.js";
import { boundedText, publicError, safeName, safeString } from "./relay-shared.js";
import { activeTabOperations, allSessionItems, assertTabQuotaAllowed, childSessionsByTabId, itemOriginV1, owned, persistState, placeInSharedAgentGroup, sessionOwningTabId, sessionOwnsTabId, sessionStates, spawnedTabOpeners, tabQuotaDecisionV1, tabQuotaViolationsV1, tabReservations, touchItem } from "./relay-state.js";
import { assertOwnedWithin, closeAllOwned, closeOwned, closeOwnedIdentity, createAgentWindowTab, tabStatusValue, waitForTab } from "./relay-tabs.js";

export async function handleHelloOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const nonce = safeString(payload.nonce, "nonce", 128);
	Object.assign(state, sessionPrincipalFromHello(payload, state.sessionId));
	// Lease-driven in T9; until then the launcher passes it through the environment.
	state.keepTabs = payload.keepTabs === true;
	// Downloads: the main agent may always; a child only after it declared a lease that
	// allows it (see the interact path). Persisted so a page-initiated download that
	// arrives before the next interact still follows the last known answer.
	if (state.leaseToken === undefined) state.allowDownload = true;
	// Never trust the client's numbers: an unusable value falls back to the defaults.
	state.tabQuotas = sanitizeBrowserTabQuotasV1(payload.tabQuotas) ?? { ...DEFAULT_BROWSER_TAB_QUOTAS_V1 };
	await persistState();
	return { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 26, nonce, ...sessionPrincipalValue(state), capabilities: ["tab-control", "claim-user-tabs", "handoff-user-tabs", "agent-tab-groups", "accessibility-snapshot", "rendered-document-text", "full-document-read", "virtualized-frame-scroll", "content-coverage", "oopif-accessibility", "screenshot", "direct-interaction", "cdp-mouse", "coordinate-click", "targeted-scroll", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query", "operation-deadline", "non-destructive-timeout", "in-place-recovery", "multi-client-multiplex", "cross-agent-transfer", "occlusion-hit-test", "deferred-console-capture", "bot-challenge-detection", "overlay-self-heal", "action-aftermath", "human-intervention-card", "demonstration-recording", "observation-scope-diff"] };
}

/** An owned agent tab that is safe to close: not current, busy, recording, dialog-blocked or waiting for a person. */
function reclaimableTabsV1(state, { limit, origin }) {
	const candidates = [];
	for (const [name, item] of state.tabsByName) {
		if (item.ownership !== "agent" || name === state.currentTabName) continue;
		if (limit === "tabsPerOrigin" && itemOriginV1(item.url) !== origin) continue;
		if ((activeTabOperations.get(item.tabId) ?? 0) > 0) continue;
		if (item.tabId === recordState.tabId || item.tabId === traceState.tabId) continue;
		if (dialogState.get(item.tabId) !== undefined) continue;
		candidates.push({ name, lastUsedAt: Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : 0, order: candidates.length });
	}
	candidates.sort((left, right) => left.lastUsedAt - right.lastUsedAt || left.order - right.order);
	return candidates.map((candidate) => candidate.name);
}

/** Plan which idle tabs must be closed before an `open`, without closing anything.
 *  Validation happens here so a later Chrome failure leaves existing tabs untouched. */
export function planReclaimedTabsForOpenV1(state, origin) {
	// Reclaiming can only reduce our own tab counts. Check every exceeded dimension
	// before touching Chrome, and reject a zero quota outright since closing cannot fix it.
	const violations = tabQuotaViolationsV1(state, origin);
	const zero = violations.find((violation) => violation.max === 0);
	if (zero !== undefined) throw new Error(zero.message);
	const nonReclaimable = violations.find((violation) => reclaimableQuotaLimitV1(violation) === undefined);
	if (nonReclaimable !== undefined) throw new Error(nonReclaimable.message);
	const planned = [];
	const excluded = new Set();
	for (let guard = 0; guard < 8; guard += 1) {
		const decision = tabQuotaDecisionV1(state, origin, excluded);
		if (decision.ok) break;
		const limit = reclaimableQuotaLimitV1(decision);
		if (limit === undefined) throw new Error(decision.message);
		const candidate = reclaimableTabsV1(state, { limit, origin }).find((name) => !excluded.has(name));
		if (candidate === undefined) throw new Error(`${decision.message}；本会话没有可回收的空闲后台 tab（正在执行、等待人工处理、打开弹窗或录制中的 tab 不会被关闭）`);
		excluded.add(candidate);
		planned.push(candidate);
	}
	const finalDecision = tabQuotaDecisionV1(state, origin, excluded);
	if (!finalDecision.ok) throw new Error(finalDecision.message);
	return planned;
}

export async function handleOpenOperationV1(state, payload, assertOperation, expectedEpoch, startedAt) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const name = safeName(payload.tabName);
	if (state.tabsByName.has(name)) throw new Error("owned tab name already exists");
	const url = safeUrl(payload.url);
	if (payload.placement !== undefined && payload.placement !== "background-tab" && payload.placement !== "agent-window") throw new Error("open placement invalid");
	const origin = itemOriginV1(url);
	// Counted here because only the service worker sees every session. Plan the
	// reclaim before creating, but close only after the new tab is registered so a
	// failed create cannot leave the agent short of tabs it already owned.
	const reclaimPlan = planReclaimedTabsForOpenV1(state, origin);
	assertOperation();
	const tab = payload.placement === "agent-window" ? await createAgentWindowTab(state, url) : await globalThis.chrome.tabs.create({ url, active: false });
	if (!Number.isInteger(tab.id)) throw new Error("tab creation failed");
	try { assertOperation(); } catch (error) {
		if (!allSessionItems().some((item) => item.tabId === tab.id) && !tabReservations.has(tab.id)) {
			tabReservations.add(tab.id);
			try { await globalThis.chrome.tabs.remove(tab.id); }
			finally { tabReservations.delete(tab.id); }
		}
		throw error;
	}
	const item = { tabId: tab.id, documentGeneration: 1, url, status: tab.status === "complete" ? "complete" : "loading", ownership: "agent", attached: false, detached: false, lastUsedAt: Date.now(), restoreAutoDiscardable: await protectFromDiscard(globalThis.chrome, tab.id) };
	state.tabsByName.set(name, item);
	state.currentTabName = name;
	const reclaimedTabNames = [];
	try {
		for (const candidate of reclaimPlan) {
			assertOperation();
			if (await closeOwned(state, candidate, assertOperation)) reclaimedTabNames.push(candidate);
		}
		// The new tab is already registered; exclude it so the check answers the same
		// pre-add question as planReclaimedTabsForOpenV1 (counts of surviving tabs).
		assertTabQuotaAllowed(state, origin, new Set([name]));
		await placeInSharedAgentGroup(tab, assertOperation);
		await attach(item, assertOperation);
		// Console capture stays off until someone reads it: `console` turns on
		// `Runtime.enable`/`Log.enable` itself and reports the real start time.
		await enableNetworkCapture(item, assertOperation);
		assertOperation();
		if (state.epoch !== expectedEpoch || state.generation === undefined) throw new Error("browser relay session changed during tab creation");
		await persistState();
		if (state.epoch !== expectedEpoch || state.generation === undefined) throw new Error("browser relay session changed during tab persistence");
	}
	catch (error) {
		// Grouping/attach fail with unrelated-looking errors when something else closed the
		// tab (e.g. a duplicate-tab extension when the URL is already open). Name that case.
		const vanished = await globalThis.chrome.tabs.get(tab.id).then(() => false, isMissingChromeTabError);
		await closeOwnedIdentity(state, name, tab.id, item, assertOperation);
		if (vanished) throw new Error("Chrome closed the new tab right after it was created; another extension (for example a duplicate-tab manager, if this URL is already open) may have closed it", { cause: error });
		throw error;
	}
	const opened = await observation(name, item, assertOperation);
	assertOperation();
	const challenge = await challengeAfterDocumentChangeV1(item, payload, "open", startedAt, assertOperation);
	const aftermath = await aftermathForActionV1({ state, item, from: item.url, generationChanged: false, spawnedTabIds: [], challenge, assertOperation });
	return { ...opened, ...(reclaimedTabNames.length === 0 ? {} : { reclaimedTabName: reclaimedTabNames[reclaimedTabNames.length - 1], ...(reclaimedTabNames.length > 1 ? { reclaimedTabNames } : {}) }), ...(challenge === undefined ? {} : { challenge }), aftermath };
}

export async function handleDiscoverOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const ownedIds = new Set([...allSessionItems().map((item) => item.tabId), ...tabReservations]);
	const tabs = (await chrome.tabs.query({ currentWindow: true })).filter((tab) => Number.isInteger(tab.id) && !ownedIds.has(tab.id) && typeof tab.url === "string" && reportableRelayUrl(tab.url) !== undefined).slice(0, 50).map((tab) => {
		const openerTabId = recordedOpenerTabId(spawnedTabOpeners, tab);
		return { tabId: tab.id, url: safeUrl(tab.url), title: boundedText(tab.title, 512), status: tab.status === "complete" ? "complete" : "loading", browserActive: tab.active === true, ...(openerTabId === undefined ? {} : { openerOwnedByYou: sessionOwnsTabId(state, openerTabId) }) };
	});
	return { schemaVersion: 1, kind: "rotom-browser-discovered-tabs", tabs };
}

export async function handleClaimOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const name = safeName(payload.tabName);
	if (state.tabsByName.has(name)) throw new Error("owned tab name already exists");
	if (!Number.isInteger(payload.tabId) || payload.tabId < 0) throw new Error("tabId invalid");
	if (tabReservations.has(payload.tabId) || allSessionItems().some((item) => item.tabId === payload.tabId)) throw new Error("tab already owned by another relay session");
	tabReservations.add(payload.tabId);
	try {
		const tab = await chrome.tabs.get(payload.tabId);
		if (!tab || typeof tab.url !== "string") throw new Error("claim tab unavailable");
		const openerTabId = recordedOpenerTabId(spawnedTabOpeners, tab);
		const openerOwner = openerTabId === undefined ? undefined : sessionOwningTabId(openerTabId);
		if (openerOwner !== undefined && openerOwner !== state) throw new Error("tab was opened from another relay session's tab; only its opener may claim it");
		const url = safeUrl(tab.url);
		// A claimed tab also occupies a slot: per-agent and global limits would be
		// meaningless if only `open` respected them.
		assertTabQuotaAllowed(state, itemOriginV1(url));
		const item = { tabId: tab.id, documentGeneration: 1, url, status: tab.status === "complete" ? "complete" : "loading", ownership: "claimed", attached: false, detached: false, lastUsedAt: Date.now(), restoreAutoDiscardable: await protectFromDiscard(globalThis.chrome, tab.id) };
		assertOperation();
		state.tabsByName.set(name, item);
		state.currentTabName = name;
		try { await attach(item, assertOperation); await persistState(); assertOperation(); }
		catch (error) { await closeOwnedIdentity(state, name, tab.id, item, assertOperation); throw error; }
		return observation(name, item, assertOperation);
	} finally { tabReservations.delete(payload.tabId); }
}

export async function handleTransferOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	const target = transferTargetSessionV1(sessionStates.values(), { rootSessionId: state.rootSessionId, toAgentId: payload.toAgentId });
	if (target === state) throw new Error("cannot transfer a tab to its current session");
	const nextName = transferredTabNameV1(name, state.agentId);
	if (target.tabsByName.has(nextName)) throw new Error("target relay session already owns that tab name");
	assertOperation();
	state.tabsByName.delete(name);
	if (state.currentTabName === name) state.currentTabName = state.tabsByName.keys().next().value;
	// Ownership history survives the move: T5 hands transferred tabs back to the
	// root session's main agent, and a claimed user tab must never be closed.
	item.transferredFrom = state.agentId;
	resetTransferredItemV1(item);
	forgetConsoleTabV1(item.tabId);
	target.tabsByName.set(nextName, item);
	await persistState();
	assertOperation();
	return { schemaVersion: 1, kind: "rotom-browser-transfer", tabName: nextName, from: state.agentId, to: target.agentId, documentGeneration: item.documentGeneration, observationEpoch: item.observationEpoch };
}

export async function handleTabsOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const tabs = await collectListedOwnedTabs({
		entries: [...state.tabsByName],
		assertOperation,
		currentTabName: state.currentTabName,
		getTargets: () => chrome.debugger.getTargets(),
		getTab: (tabId) => chrome.tabs.get(tabId),
		normalizeUrl: safeUrl,
		onDetached: (item) => childSessionsByTabId.delete(item.tabId),
	});
	await persistState();
	// A dialog is tab state the client cannot see otherwise; `tabs` stays exempt so
	// the agent can always find out which tabs are blocked.
	const withDialogs = tabs.map((tab) => {
		const dialog = dialogState.get(tab.tabId);
		return dialog === undefined ? tab : { ...tab, dialog };
	});
	return { schemaVersion: 1, kind: "rotom-browser-tabs", ...sessionPrincipalValue(state), tabs: withDialogs };
}

export async function handleSwitchOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	state.currentTabName = name;
	touchItem(item);
	await persistState();
	assertOperation();
	return observation(name, item, assertOperation);
}

export async function handleWaitOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	return waitForTab(name, item, payload, assertOperation);
}

export async function handleNavigateOperationV1(state, payload, assertOperation, expectedEpoch, startedAt) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	if (payload.url !== undefined && payload.history !== undefined) throw new Error("navigate 只能给 url 或 history 之一");
	if (payload.url === undefined && payload.history !== "back" && payload.history !== "forward" && payload.history !== "reload") throw new Error("navigate 需要 url 或 history: back/forward/reload");
	return navigateOwned(name, item, payload, assertOperation, startedAt);
}

export async function handleCloseOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	if (payload.all === true) { const count = state.tabsByName.size; await closeAllOwned(state, assertOperation); return { schemaVersion: 1, kind: "rotom-browser-close", closed: count }; }
	const name = payload.tabName === undefined ? state.currentTabName : safeName(payload.tabName);
	if (!name) return { schemaVersion: 1, kind: "rotom-browser-close", closed: 0 };
	return { schemaVersion: 1, kind: "rotom-browser-close", closed: await closeOwned(state, name, assertOperation) ? 1 : 0 };
}

export async function handleHandoffOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	const tabId = item.tabId;
	if (item.ownership === "claimed") await releaseDiscardProtection(globalThis.chrome, item);
	const preserved = item.ownership === "claimed";
	await closeOwned(state, name, assertOperation);
	return { schemaVersion: 1, kind: "rotom-browser-handoff", tabName: name, tabId, preserved };
}

export async function handleRecoverOperationV1(state, payload, assertOperation, expectedEpoch) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	try { await attach(item, assertOperation); assertOperation(); }
	catch (error) {
		assertOperation();
		item.attached = false;
		item.detached = true;
		await persistState();
		throw new Error(`browser recover failed for tab ${name}: ${publicError(error)}`);
	}
	const target = await tabStatusValue(state, name, item, await chrome.debugger.getTargets(), assertOperation);
	assertOperation();
	await persistState();
	assertOperation();
	return { schemaVersion: 1, kind: "rotom-browser-tabs", tabs: [target] };
}
