// What the toolbar icon says, and which tabs may be handed to an agent at all.
//
// The icon is three characters of state, so it has to be unambiguous and conservative: a
// `WAIT` that is really a dead session teaches the person to ignore the badge, and an `ON`
// that was never withdrawn teaches them to trust a tab the agent no longer sees. Precedence
// therefore follows urgency (waiting > running > linked) and the text is a fixed vocabulary.

export const BADGE_TEXT_V1 = { waiting: "WAIT", running: "RUN", linked: "ON" };
export const BADGE_COLOR_V1 = { waiting: "#b45309", running: "#1d4ed8", linked: "#15803d" };
export const BADGE_TITLE_V1 = {
	waiting: "Rotom: waiting for you in a tab (click to stop and take the tab back)",
	running: "Rotom: working in a tab (click to take it back)",
	linked: "Rotom: connected (click to lend or reclaim this tab)",
	unlinked: "Rotom: not connected to the desktop app (click to connect)",
};

/**
 * Badge for the current relay state, or `undefined` when there is nothing to admit: an
 * unlinked relay shows no badge rather than a stale one.
 */
export function badgeStateV1({ linked, running, waiting }) {
	if (waiting === true) return { text: BADGE_TEXT_V1.waiting, color: BADGE_COLOR_V1.waiting, title: BADGE_TITLE_V1.waiting };
	if (running === true) return { text: BADGE_TEXT_V1.running, color: BADGE_COLOR_V1.running, title: BADGE_TITLE_V1.running };
	if (linked === true) return { text: BADGE_TEXT_V1.linked, color: BADGE_COLOR_V1.linked, title: BADGE_TITLE_V1.linked };
	return undefined;
}

/** A tab that has no page to attach to cannot be lent: the relay would fail after claiming it. */
export const UNLENDABLE_SCHEME_PATTERN_V1 = /^(chrome|chrome-extension|chrome-untrusted|chrome-search|devtools|about|edge|view-source|data|blob|javascript|file):/u;
/** Chrome Web Store pages refuse debugger access by policy. */
export const WEBSTORE_HOSTS_V1 = ["chromewebstore.google.com", "chrome.google.com"];

/**
 * Why this URL cannot be lent, or undefined when it can. Returning the reason instead of a
 * boolean is deliberate: the click has to answer the person with something they can act on.
 */
export function lendRefusalV1(url) {
	if (typeof url !== "string" || url.length === 0) return "no-url";
	if (UNLENDABLE_SCHEME_PATTERN_V1.test(url)) return "internal-page";
	let parsed;
	try { parsed = new URL(url); }
	catch { return "no-url"; }
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "internal-page";
	if (WEBSTORE_HOSTS_V1.includes(parsed.hostname) && (parsed.hostname === "chromewebstore.google.com" || parsed.pathname.startsWith("/webstore"))) return "web-store";
	return undefined;
}

/** Human-readable consequence of a click that could not lend or reclaim. */
export function clickOutcomeTitleV1(outcome) {
	if (outcome?.ok === true && outcome.action === "lend") return `Rotom: lent this tab as "${outcome.tabName}"`;
	if (outcome?.ok === true && outcome.action === "reclaim") return "Rotom: took this tab back; the agent no longer sees it";
	if (outcome?.ok === true && outcome.action === "connect") return "Rotom: connecting to the desktop app…";
	if (outcome?.reason === "internal-page") return "Rotom: internal pages cannot be lent to the agent";
	if (outcome?.reason === "web-store") return "Rotom: the Web Store blocks extension control, so it cannot be lent";
	if (outcome?.reason === "quota") return `Rotom: this session already holds its tab limit`;
	if (outcome?.reason === "name-exhausted") return "Rotom: this session has no free tab name left";
	if (outcome?.reason === "no-active-tab") return "Rotom: no active tab to lend";
	if (outcome?.reason === "adopt-failed") return "Rotom: the tab could not be attached; nothing was lent";
	return BADGE_TITLE_V1.unlinked;
}