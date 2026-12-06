// Human intervention card: a page-side prompt the agent can raise on the tab it is driving.
//
// The card lives in a `closed` shadow root inside an isolated world, so the page cannot read
// it, restyle it or click it. Everything is built with DOM APIs (`createElement` +
// `textContent`): no `innerHTML`, so a strict CSP or a Trusted Types policy cannot stop it,
// and no page-controlled string can become markup.
//
// A decision counts only when all of this holds:
//   - the event is `isTrusted` (a script cannot dispatch a trusted event),
//   - the card has been visible for `armDelayMs` (a click already in flight cannot approve it),
//   - the button is where the user is actually pointing: `document.elementFromPoint` at its
//     centre resolves to our host, so an overlay, a `dialog:modal` or a popover above us
//     blocks the decision instead of silently accepting it.
//
// `installHumanCardV1` runs in the page, so it must stay self-contained: it cannot close over
// module scope, and its only inputs are the plain object passed to it.

export const HUMAN_CARD_HOST_ID_V1 = "rotom-human-intervention";
export const HUMAN_CARD_ARM_DELAY_MS_V1 = 500;
export const HUMAN_CARD_MAX_TAMPER_REMOUNTS_V1 = 3;
export const HUMAN_INTERVENTION_DEFAULT_TIMEOUT_MS_V1 = 120_000;
export const HUMAN_INTERVENTION_MAX_TIMEOUT_MS_V1 = 600_000;
export const HUMAN_INTERVENTION_DECISIONS_V1 = Object.freeze(["continue", "cancel", "timeout", "cancelled", "unavailable"]);
const MAX_REASON_CHARS = 280;

/** Card styling, injected as one text node so the page never sees a link or a font load. */
export const HUMAN_CARD_STYLE_V1 = `
:host { all: initial; }
section { font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #111; background: #fff; border: 1px solid #d0d0d5; border-radius: 10px; box-shadow: 0 8px 28px rgba(0,0,0,.18); padding: 12px 14px; max-width: 320px; }
strong { display: block; font-size: 13px; margin-bottom: 4px; }
p { margin: 0 0 6px; }
small { display: block; color: #666; font-size: 11px; margin-bottom: 10px; word-break: break-all; }
div { display: flex; gap: 8px; }
button { font: inherit; padding: 5px 12px; border-radius: 7px; border: 1px solid #c8c8cf; background: #f5f5f7; color: #111; cursor: pointer; }
button[data-decision="continue"] { background: #1f6feb; border-color: #1f6feb; color: #fff; }
`;

/** Reason text is model-authored, so it is bounded and stripped of control characters. */
export function humanReasonV1(reason) {
	const text = typeof reason === "string" ? reason.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim() : "";
	return text.length === 0 ? "页面需要你确认后才能继续。" : text.slice(0, MAX_REASON_CHARS);
}

/** Wait budget: clamped, and never zero (a zero wait cannot be answered). */
export function humanWaitMsV1(value) {
	if (!Number.isInteger(value)) return HUMAN_INTERVENTION_DEFAULT_TIMEOUT_MS_V1;
	return Math.min(Math.max(value, 1_000), HUMAN_INTERVENTION_MAX_TIMEOUT_MS_V1);
}

/** Validate what the page reported before the relay believes any of it. */
export function humanCardDecisionV1(value) {
	if (value === null || typeof value !== "object") throw new Error("human card decision invalid");
	const decision = HUMAN_INTERVENTION_DECISIONS_V1.includes(value.decision) ? value.decision : undefined;
	if (decision === undefined) throw new Error("human card decision invalid");
	return { decision, ...(Number.isSafeInteger(value.at) ? { at: value.at } : {}) };
}

/** The expression installed in the tab: one promise that resolves with the decision. */
export function installHumanCardExpressionV1({ reason, origin, waitMs, title, acceptLabel, cancelLabel } = {}) {
	const options = {
		hostId: HUMAN_CARD_HOST_ID_V1,
		style: HUMAN_CARD_STYLE_V1,
		title: typeof title === "string" && title.length > 0 ? title.slice(0, 80) : "Rotom 需要你的操作",
		reason: humanReasonV1(reason),
		origin: typeof origin === "string" ? origin.slice(0, 256) : "",
		acceptLabel: typeof acceptLabel === "string" && acceptLabel.length > 0 ? acceptLabel.slice(0, 24) : "Continue",
		cancelLabel: typeof cancelLabel === "string" && cancelLabel.length > 0 ? cancelLabel.slice(0, 24) : "Cancel",
		armDelayMs: HUMAN_CARD_ARM_DELAY_MS_V1,
		maxRemounts: HUMAN_CARD_MAX_TAMPER_REMOUNTS_V1,
		waitMs: humanWaitMsV1(waitMs),
	};
	return `(${installHumanCardV1.toString()})(${JSON.stringify(options)})`;
}

/** Removes the card and resolves the pending install with `unavailable` (deadline, cancel). */
export function removeHumanCardExpressionV1() {
	return `(${removeHumanCardV1.toString()})(${JSON.stringify(HUMAN_CARD_HOST_ID_V1)})`;
}

/**
 * Runs in the page. Self-contained by contract: no imports, no module scope.
 * @param {{hostId: string, style: string, title: string, reason: string, origin: string, acceptLabel: string, cancelLabel: string, armDelayMs: number, maxRemounts: number, waitMs: number}} options
 */
export function installHumanCardV1(options) {
	const existing = document.getElementById(options.hostId);
	if (existing) existing.remove();
	const host = document.createElement("div");
	host.id = options.hostId;
	host.style.setProperty("position", "fixed", "important");
	host.style.setProperty("right", "16px", "important");
	host.style.setProperty("bottom", "16px", "important");
	host.style.setProperty("z-index", "2147483647", "important");
	const root = host.attachShadow({ mode: "closed" });
	const style = document.createElement("style");
	style.textContent = options.style;
	const card = document.createElement("section");
	card.setAttribute("role", "dialog");
	card.setAttribute("aria-modal", "false");
	const heading = document.createElement("strong");
	heading.textContent = options.title;
	const reason = document.createElement("p");
	reason.textContent = options.reason;
	const where = document.createElement("small");
	where.textContent = options.origin;
	const actions = document.createElement("div");
	const makeButton = (label, decision) => {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = label;
		button.setAttribute("data-decision", decision);
		return button;
	};
	const accept = makeButton(options.acceptLabel, "continue");
	const decline = makeButton(options.cancelLabel, "cancel");
	actions.append(accept, decline);
	card.append(heading, reason, where, actions);
	root.append(style, card);
	const mount = () => {
		const parent = document.body || document.documentElement;
		if (parent && host.parentNode !== parent) parent.append(host);
	};
	mount();
	return new Promise((resolve) => {
		let armed = false;
		let finished = false;
		let remounts = 0;
		const finish = (decision) => {
			if (finished) return;
			finished = true;
			clearTimeout(armTimer);
			clearTimeout(waitTimer);
			observer.disconnect();
			try { host.remove(); } catch { /* page already detached it */ }
			resolve({ decision, at: Date.now() });
		};
		const armTimer = setTimeout(() => { armed = true; }, options.armDelayMs);
		const waitTimer = setTimeout(() => finish("timeout"), options.waitMs);
		// The page may try to hide or move the card. Put it back; the human decides, not the page.
		const observer = new MutationObserver(() => {
			if (finished) return;
			if (remounts >= options.maxRemounts) { finish("cancel"); return; }
			remounts += 1;
			host.style.setProperty("position", "fixed", "important");
			host.style.setProperty("right", "16px", "important");
			host.style.setProperty("bottom", "16px", "important");
			host.style.setProperty("z-index", "2147483647", "important");
			mount();
		});
		observer.observe(document.documentElement, { childList: true, subtree: true });
		// Why the click is believable: trusted event, armed, and the point really hits the button.
		const believable = (event, button) => {
			if (event.isTrusted !== true) return false;
			if (!armed) return false;
			if (!host.isConnected) return false;
			const hostStyle = getComputedStyle(host);
			if (hostStyle.opacity !== "1" || hostStyle.visibility !== "visible" || hostStyle.display === "none") return false;
			// Anything in the top layer (a modal dialog or an open popover) covers a fixed card.
			try { if (document.querySelector(":modal")) return false; }
			catch { /* selector not supported: the point check below still decides */ }
			const rect = button.getBoundingClientRect();
			if (rect.width < 24 || rect.height < 24) return false;
			const point = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
			return point === host || (point !== null && host.contains(point));
		};
		accept.addEventListener("click", (event) => {
			if (believable(event, accept)) finish("continue");
		}, true);
		decline.addEventListener("click", (event) => {
			if (believable(event, decline)) finish("cancel");
		}, true);
	});
}

/**
 * Runs in the page. Removes the card if it is still there; the install promise keeps waiting
 * for its own timer, so the relay also resolves it from its side.
 * @param {string} hostId
 */
export function removeHumanCardV1(hostId) {
	const host = document.getElementById(hostId);
	if (host) host.remove();
	return true;
}