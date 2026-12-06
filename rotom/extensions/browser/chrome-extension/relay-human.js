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
import { itemOriginV1 } from "./relay-state.js";

const COMMAND_WAIT_MS = 4_000;
/** How long a navigation may keep the card off screen before we give up re-installing. */
const MAX_CARD_INSTALLATIONS = 2;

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
	// One bounded CDP command: a reply or nothing, never an error that hides the decision.
	const send = async (method, params) => {
		const reply = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, method, params), COMMAND_WAIT_MS);
		if (!reply.ok) throw new Error(`human card command ${method} unavailable`);
		return reply.value;
	};
	let decision = "unavailable";
	let installations = 0;
	for (let attempt = 0; attempt < MAX_CARD_INSTALLATIONS && Date.now() < deadlineAt; attempt += 1) {
		const world = await createCardWorldV1(send).catch(() => undefined);
		if (world === undefined) break;
		installations += 1;
		const remaining = Math.max(1_000, deadlineAt - Date.now());
		const settled = await raceCardOutcomesV1({
			send,
			chrome,
			tabId: item.tabId,
			contextId: world.contextId,
			expression: installHumanCardExpressionV1({ reason, origin, waitMs: remaining }),
			remaining,
		});
		// Always remove what we installed: a card left behind would block the next call.
		await send("Runtime.evaluate", { expression: removeHumanCardExpressionV1(), contextId: world.contextId, returnByValue: true }).catch(() => undefined);
		if (settled.kind === "decision") {
			decision = humanCardDecisionV1(settled.value).decision;
			break;
		}
		if (settled.kind === "timeout") { decision = "timeout"; break; }
		decision = "cancelled";
		if (settled.kind !== "navigation") break;
		// A navigation replaced the document; try once more inside the same budget.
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
async function createCardWorldV1(send) {
	const tree = await send("Page.getFrameTree");
	const frameId = tree?.frameTree?.frame?.id;
	if (typeof frameId !== "string") throw new Error("human card frame unavailable");
	const created = await send("Page.createIsolatedWorld", { frameId, worldName: `rotom-human-card-${Math.floor(Math.random() * 0x1_0000_0000).toString(16)}` });
	if (!Number.isSafeInteger(created?.executionContextId) || created.executionContextId < 1) throw new Error("human card world unavailable");
	return { frameId, contextId: created.executionContextId };
}

/**
 * Three ways this ends: the human decided, the budget ran out, or the document went away.
 * The page timer and the relay backstop use the same budget; whichever answers first wins,
 * so a throttled background timer cannot stretch the wait past its deadline.
 */
async function raceCardOutcomesV1({ send, chrome, tabId, contextId, expression, remaining }) {
	const evaluated = send("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true, userGesture: false })
		.then((reply) => ({ kind: "decision", value: reply?.result?.value }))
		.catch(() => ({ kind: "lost" }));
	const backstop = new Promise((resolve) => setTimeout(() => resolve({ kind: "timeout" }), remaining));
	const navigation = navigationWithinV1(chrome, tabId, remaining).then(() => ({ kind: "navigation" }));
	return Promise.race([evaluated, backstop, navigation]);
}

/** Resolve when this tab's document changes, so the card can be re-installed on the new one. */
function navigationWithinV1(chrome, tabId, timeoutMs) {
	return new Promise((resolve) => {
		let timer;
		const listener = (_source, method, params) => {
			if (method !== "Page.frameNavigated" || params?.frame?.parentId !== undefined) return;
			finish();
		};
		const finish = () => {
			clearTimeout(timer);
			try { chrome.debugger.onEvent.removeListener(listener); }
			catch { /* the relay may have detached the tab already */ }
			resolve();
		};
		timer = setTimeout(finish, timeoutMs);
		try { chrome.debugger.onEvent.addListener(listener); }
		catch { clearTimeout(timer); resolve(); }
	});
}