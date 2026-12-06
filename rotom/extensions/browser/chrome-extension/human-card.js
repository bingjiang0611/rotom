// Human intervention card: a page-side prompt the agent can raise on the tab it is driving.
//
// The card lives in a `closed` shadow root inside an isolated world, so the page cannot read
// it, restyle it or click it. Everything is built with DOM APIs (`createElement` +
// `textContent`): no `innerHTML`, so a strict CSP or a Trusted Types policy cannot stop it,
// and no page-controlled string can become markup.
//
// Styles are inline `!important` declarations, not a `<style>` element: a strict `style-src`
// CSP silently drops a `<style>` node, which would leave an unstyled card whose buttons are
// smaller than the hit-test minimum and therefore unclickable forever.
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
export const HUMAN_CARD_MIN_TARGET_PX_V1 = 24;
export const HUMAN_INTERVENTION_DEFAULT_TIMEOUT_MS_V1 = 120_000;
export const HUMAN_INTERVENTION_MAX_TIMEOUT_MS_V1 = 600_000;
export const HUMAN_INTERVENTION_DECISIONS_V1 = Object.freeze(["continue", "cancel", "timeout", "cancelled", "unavailable"]);
const MAX_REASON_CHARS = 280;

/**
 * Inline style declarations, applied with `setProperty(property, value, "important")`.
 * `important` matters: a page rule such as `div { position: static !important }` would
 * otherwise move the card and make the hit test fail for reasons the human cannot see.
 */
export const HUMAN_CARD_STYLES_V1 = Object.freeze({
	host: Object.freeze([
		["all", "initial"],
		["position", "fixed"],
		["right", "16px"],
		["bottom", "16px"],
		["z-index", "2147483647"],
		["display", "block"],
		["opacity", "1"],
		["visibility", "visible"],
		["transform", "none"],
	]),
	card: Object.freeze([
		["font-family", "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"],
		["font-size", "13px"],
		["line-height", "1.45"],
		["color", "#111"],
		["background", "#fff"],
		["border", "1px solid #d0d0d5"],
		["border-radius", "10px"],
		["box-shadow", "0 8px 28px rgba(0,0,0,.18)"],
		["padding", "12px 14px"],
		["max-width", "320px"],
		["box-sizing", "border-box"],
	]),
	title: Object.freeze([["display", "block"], ["font-size", "13px"], ["font-weight", "600"], ["margin", "0 0 4px"]]),
	body: Object.freeze([["margin", "0 0 6px"]]),
	origin: Object.freeze([["display", "block"], ["color", "#666"], ["font-size", "11px"], ["margin", "0 0 10px"], ["word-break", "break-all"]]),
	actions: Object.freeze([["display", "flex"], ["gap", "8px"], ["margin", "0"]]),
	button: Object.freeze([
		["font", "inherit"],
		["padding", "6px 14px"],
		["min-width", "72px"],
		["min-height", `${HUMAN_CARD_MIN_TARGET_PX_V1}px`],
		["border-radius", "7px"],
		["border", "1px solid #c8c8cf"],
		["background", "#f5f5f7"],
		["color", "#111"],
		["cursor", "pointer"],
		["display", "inline-block"],
	]),
	primary: Object.freeze([["background", "#1f6feb"], ["border", "1px solid #1f6feb"], ["color", "#fff"]]),
});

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
		styles: HUMAN_CARD_STYLES_V1,
		title: typeof title === "string" && title.length > 0 ? title.slice(0, 80) : "Rotom 需要你的操作",
		reason: humanReasonV1(reason),
		origin: typeof origin === "string" ? origin.slice(0, 256) : "",
		acceptLabel: typeof acceptLabel === "string" && acceptLabel.length > 0 ? acceptLabel.slice(0, 24) : "Continue",
		cancelLabel: typeof cancelLabel === "string" && cancelLabel.length > 0 ? cancelLabel.slice(0, 24) : "Cancel",
		armDelayMs: HUMAN_CARD_ARM_DELAY_MS_V1,
		maxRemounts: HUMAN_CARD_MAX_TAMPER_REMOUNTS_V1,
		minimumTargetPx: HUMAN_CARD_MIN_TARGET_PX_V1,
		waitMs: humanWaitMsV1(waitMs),
	};
	return `(${installHumanCardV1.toString()})(${JSON.stringify(options)})`;
}

/** Removes the card and leaves the pending install to its own timer. */
export function removeHumanCardExpressionV1() {
	return `(${removeHumanCardV1.toString()})(${JSON.stringify(HUMAN_CARD_HOST_ID_V1)})`;
}

/**
 * Runs in the page. Self-contained by contract: no imports, no module scope.
 * @param {{hostId: string, styles: Record<string, string[][]>, title: string, reason: string, origin: string, acceptLabel: string, cancelLabel: string, armDelayMs: number, maxRemounts: number, minimumTargetPx: number, waitMs: number}} options
 */
export function installHumanCardV1(options) {
	const paint = (element, declarations) => {
		for (const [property, value] of declarations) element.style.setProperty(property, value, "important");
	};
	const existing = document.getElementById(options.hostId);
	if (existing) existing.remove();
	const host = document.createElement("div");
	host.id = options.hostId;
	paint(host, options.styles.host);
	const root = host.attachShadow({ mode: "closed" });
	const card = document.createElement("section");
	card.setAttribute("role", "dialog");
	card.setAttribute("aria-modal", "false");
	paint(card, options.styles.card);
	const heading = document.createElement("strong");
	heading.textContent = options.title;
	paint(heading, options.styles.title);
	const reason = document.createElement("p");
	reason.textContent = options.reason;
	paint(reason, options.styles.body);
	const where = document.createElement("small");
	where.textContent = options.origin;
	paint(where, options.styles.origin);
	const actions = document.createElement("div");
	paint(actions, options.styles.actions);
	const makeButton = (label, decision, primary) => {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = label;
		button.setAttribute("data-decision", decision);
		paint(button, options.styles.button);
		if (primary) paint(button, options.styles.primary);
		return button;
	};
	const accept = makeButton(options.acceptLabel, "continue", true);
	const decline = makeButton(options.cancelLabel, "cancel", false);
	actions.append(accept, decline);
	card.append(heading, reason, where, actions);
	root.append(card);
	const mount = () => {
		const parent = document.body || document.documentElement;
		if (parent && host.parentNode !== parent) parent.append(host);
	};
	mount();
	return new Promise((resolve) => {
		let armed = false;
		let finished = false;
		let remounts = 0;
		// Skip shorthand properties like `all` (Chromium splits `all: initial` once any
		// longhand is set after it, so `getPropertyValue("all")` becomes "") and capture
		// the post-paint CSSOM serialization as the baseline so normalizations match.
		const trackedHostProps = options.styles.host.map(([property]) => property).filter((property) => property !== "all");
		const hostStyleSignature = () => trackedHostProps
			.map((property) => `${property}:${host.style.getPropertyValue(property)}:${host.style.getPropertyPriority(property)}`)
			.join("|");
		const expectedHostStyle = hostStyleSignature();
		const finish = (decision) => {
			if (finished) return;
			finished = true;
			clearTimeout(armTimer);
			clearTimeout(waitTimer);
			observer.disconnect();
			try { host.remove(); } catch { /* page already detached it */ }
			resolve({ decision, at: Date.now() });
		};
		const observe = () => {
			if (finished) return;
			try {
				// Child-list only, so an unrelated re-render cannot even interrupt the callback;
				// the host's own attributes are the only ones that matter.
				observer.observe(document.documentElement, { childList: true, subtree: true });
				observer.observe(host, { attributes: true, attributeFilter: ["style", "class", "hidden"] });
			}
			catch { /* nothing to observe on a document the page replaced */ }
		};
		// The page may hide or move the card, or drop it entirely. React only to that: a busy
		// page mutates unrelated DOM hundreds of times a second and must not count as tampering.
		const restore = () => {
			if (finished) return;
			if (remounts >= options.maxRemounts) { finish("cancel"); return; }
			remounts += 1;
			// Disconnect first: our own writes would otherwise re-enter this callback.
			observer.disconnect();
			try {
				paint(host, options.styles.host);
				mount();
			}
			finally { observe(); }
		};
		const inspect = () => {
			if (finished) return;
			if (!host.isConnected) { restore(); return; }
			if (hostStyleSignature() !== expectedHostStyle) restore();
		};
		const armTimer = setTimeout(() => { armed = true; }, options.armDelayMs);
		const waitTimer = setTimeout(() => finish("timeout"), options.waitMs);
		const observer = new MutationObserver(() => inspect());
		observe();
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
			if (rect.width < options.minimumTargetPx || rect.height < options.minimumTargetPx) return false;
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