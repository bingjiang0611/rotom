// Human intervention: install the card, wait for a decision, clean up.
//
// The wait is deliberately lock-free (see `request-locks.js`): it is the one operation whose
// normal outcome is "nothing happened for two minutes", so holding the session lock would
// freeze every other tab of the same session for that long. Only the acting tab's own lock is
// held, which keeps that tab's operations ordered.
//
// The decision comes back from one `Runtime.evaluate` that resolves inside the page. Nothing
// is exposed to the main world, so the page has no function to call and no promise to resolve:
// the only way to finish is a trusted click on our own shadow button.
import { humanCardDecisionV1, humanReasonV1, humanWaitMsV1, installHumanCardExpressionV1, removeHumanCardExpressionV1 } from "./human-card.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { activeHumanTabs, itemOriginV1 } from "./relay-state.js";
import { registerPendingWaitV1 } from "./wait-registry.js";

/** Framing commands (frame tree, world creation, cleanup) are quick and must not hang. */
export const CARD_COMMAND_WAIT_MS_V1 = 4_000;
const COMMAND_WAIT_MS = CARD_COMMAND_WAIT_MS_V1;
/**
 * Installations are capped, not fixed: a login flow can bounce through OAuth and 2FA in
 * several documents before the human actually sees the card.
 */
const MAX_CARD_INSTALLATIONS = 8;
/** After a navigation, wait at most this long for the new document to accept a world. */
const CARD_READY_WAIT_MS = 1_500;
/** Cleanup is best effort: a page that never answers must not stretch the wait. */
export const CARD_CLEANUP_WAIT_MS_V1 = 500;
const CARD_READY_POLL_MS = 100;

export const HUMAN_WAIT_ORIGIN_PATTERN_V1 = /^https?:/u;

/** Deadline the dispatcher uses for this operation: the human's budget plus cleanup. */
export function humanInterventionDeadlineMsV1(payload) {
	return humanWaitMsV1(payload?.timeoutMs) + COMMAND_WAIT_MS + 2_000;
}

export async function requestHumanInterventionV1({ item, payload, assertOperation }) {
	if (typeof globalThis.chrome === "undefined") throw new Error("chrome API unavailable");
	const chrome = globalThis.chrome;
	assertOperation();
	if (!HUMAN_WAIT_ORIGIN_PATTERN_V1.test(item.url ?? "")) throw new Error("request_human 只适用于 http(s) 网页标签；内部页无法展示卡片");
	const origin = itemOriginV1(item.url);
	const reason = humanReasonV1(payload.reason);
	const waitMs = humanWaitMsV1(payload.timeoutMs);
	const startedAt = Date.now();
	const deadlineAt = startedAt + waitMs;
	const debuggee = { tabId: item.tabId };
	activeHumanTabs.add(item.tabId);
	try { return await requestHumanInterventionInnerV1({ item, payload, assertOperation, chrome, origin, reason, waitMs, startedAt, deadlineAt, debuggee }); }
	finally { activeHumanTabs.delete(item.tabId); }
}

async function requestHumanInterventionInnerV1({ item, payload, assertOperation, chrome, origin, reason, waitMs, startedAt, deadlineAt, debuggee }) {
	// One bounded CDP command: a reply or nothing, never an error that hides the decision.
	const send = async (method, params) => {
		const reply = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, method, params), COMMAND_WAIT_MS);
		if (!reply.ok) throw new Error(`human card command ${method} unavailable`);
		return reply.value;
	};
	let decision = "unavailable";
	let installations = 0;
	let navigatedBefore = false;
	for (let attempt = 0; attempt < MAX_CARD_INSTALLATIONS && Date.now() < deadlineAt; attempt += 1) {
		// After a navigation the new document needs a moment before it accepts an isolated
		// world; retrying blind would spend the budget on "world unavailable" errors.
		const world = navigatedBefore
			? await waitForCardWorldV1(send, deadlineAt - Date.now())
			: await createCardWorldV1(send).catch(() => undefined);
		if (world === undefined) {
			if (navigatedBefore) continue;
			break;
		}
		installations += 1;
		const remaining = Math.max(1_000, deadlineAt - Date.now());
		const settled = await raceCardOutcomesV1({
			chrome,
			tabId: item.tabId,
			contextId: world.contextId,
			expression: installHumanCardExpressionV1({ reason, origin, waitMs: remaining }),
			remaining,
		});
		// Always remove what we installed: a card left behind would block the next call.
		await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", { expression: removeHumanCardExpressionV1(), contextId: world.contextId, returnByValue: true }), CARD_CLEANUP_WAIT_MS_V1);
		if (settled.kind === "decision") {
			decision = humanCardDecisionV1(settled.value).decision;
			break;
		}
		if (settled.kind === "timeout") { decision = "timeout"; break; }
		// A world that disappeared exactly when the budget ran out is a timeout, not a cancel.
		if (settled.kind === "lost" && Date.now() >= deadlineAt - 250) { decision = "timeout"; break; }
		// Only a real document change is worth re-installing; anything else ends the wait.
		if (settled.kind !== "navigation") { decision = "cancelled"; break; }
		navigatedBefore = true;
	}
	return {
		schemaVersion: 1,
		kind: "rotom-browser-human-intervention",
		decision,
		origin,
		reason,
		waitedMs: Math.max(0, Date.now() - startedAt),
		installations,
	};
}

/** One isolated world per installation, so a stale context id cannot be reused. */
export async function createCardWorldV1(send) {
	const tree = await send("Page.getFrameTree");
	const frameId = tree?.frameTree?.frame?.id;
	if (typeof frameId !== "string") throw new Error("human card frame unavailable");
	const created = await send("Page.createIsolatedWorld", { frameId, worldName: `rotom-human-card-${Math.floor(Math.random() * 0x1_0000_0000).toString(16)}` });
	if (!Number.isSafeInteger(created?.executionContextId) || created.executionContextId < 1) throw new Error("human card world unavailable");
	return { frameId, contextId: created.executionContextId, url: typeof tree?.frameTree?.frame?.url === "string" ? tree.frameTree.frame.url : undefined };
}

/** Bounded retry while the new document comes up; gives up when the budget runs out. */
export async function waitForCardWorldV1(send, budgetMs) {
	const until = Date.now() + Math.min(CARD_READY_WAIT_MS, Math.max(0, budgetMs));
	do {
		const world = await createCardWorldV1(send).catch(() => undefined);
		if (world !== undefined) return world;
		await new Promise((resolve) => setTimeout(resolve, CARD_READY_POLL_MS));
	} while (Date.now() < until);
	return undefined;
}

/**
 * Three ways this ends: the human decided, the budget ran out, or the document went away.
 *
 * The decision evaluate waits as long as the human takes — it must not inherit the short
 * framing budget, or anyone slower than four seconds would be cancelled. The backstop timer
 * and the navigation listener use the same `remaining` budget and are torn down when the race
 * settles, so a later navigation cannot resolve a wait that already ended.
 */
export async function raceCardOutcomesV1({ chrome, tabId, contextId, expression, remaining }) {
	let timer;
	// The evaluate outlives the backstop by a small margin: that way "the human was too slow"
	// is reported as a timeout instead of racing the evaluate's own deadline and sometimes
	// surfacing as a lost world.
	const decided = valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
		expression,
		contextId,
		awaitPromise: true,
		returnByValue: true,
		userGesture: false,
	}), remaining + 250).then((reply) => (reply.ok ? { kind: "decision", value: reply.value?.result?.value } : { kind: "lost" }));
	const backstop = new Promise((resolve) => { timer = setTimeout(() => resolve({ kind: "timeout" }), remaining); });
	const navigation = navigationWithinV1(chrome, tabId);
	// A person taking the tab back ends the wait from outside; exporting it here is what makes
	// the toolbar's one-click reclaim able to stop a two-minute wait immediately.
	let cancelResolution;
	const cancelled = new Promise((resolve) => { cancelResolution = () => resolve({ kind: "cancelled" }); });
	const unregister = registerPendingWaitV1(tabId, cancelResolution);
	try {
		return await Promise.race([decided, backstop, navigation.signal, cancelled]);
	}
	finally {
		clearTimeout(timer);
		navigation.dispose();
		unregister();
	}
}

/**
 * Resolve on a main-frame navigation of *this* tab only. Another tab navigating must not end
 * the wait, and an idle wait is not a navigation: no timer resolves this signal, so a timeout
 * is always classified by the backstop above.
 */
function navigationWithinV1(chrome, tabId) {
	let dispose = () => undefined;
	const signal = new Promise((resolve) => {
		let listener;
		const finish = () => {
			try { chrome.debugger.onEvent.removeListener(listener); }
			catch { /* the relay may have detached the tab already */ }
			resolve({ kind: "navigation" });
		};
		listener = (source, method, params) => {
			if (method !== "Page.frameNavigated") return;
			// `source.tabId` is what makes this tab-scoped; without it any tab's navigation ends
			// the wait and the card is re-installed on a page nobody was asked about.
			if (source?.tabId !== tabId) return;
			if (params?.frame?.parentId !== undefined) return;
			finish();
		};
		dispose = () => {
			try { chrome.debugger.onEvent.removeListener(listener); }
			catch { /* already gone */ }
		};
		try { chrome.debugger.onEvent.addListener(listener); }
		catch { dispose(); }
	});
	return { signal, dispose: () => dispose() };
}