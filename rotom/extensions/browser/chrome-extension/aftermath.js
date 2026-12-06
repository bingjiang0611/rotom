// Structured aftermath for one interaction or navigation.
//
// The point is to answer "what did that action actually cause" without a second call:
// whether the document changed, where it went, whether Chrome replaced the page with its
// own error screen, which popups it opened and what happened to them, and whether a bot
// shield or a dialog is now in the way. Everything here is derived from signals the relay
// already has; a signal that was not observed is omitted instead of reported as zero.

export const MAX_AFTERMATH_NEW_TABS_V1 = 8;

/** Origins are compared lowercased; a popup with no URL has no origin. */
export function popupOriginV1(url) {
	if (typeof url !== "string" || url.length === 0) return undefined;
	try { return new URL(url).origin; }
	catch { return undefined; }
}

/**
 * Chrome shows its own error screen instead of the page; the URL is kept because it says
 * which host failed, and it is the one thing the model cannot re-derive afterwards.
 */
export function browserErrorPageV1(url) {
	if (typeof url !== "string") return undefined;
	if (url.startsWith("chrome-error://")) return { kind: "chrome-error", url };
	if (url.startsWith("edge-error://") || url.startsWith("about:neterror")) return { kind: "network-error", url };
	return undefined;
}

/**
 * Name for an adopted popup. Tab names are model-visible and must stay in the same
 * alphabet: `popup-1`, `popup-2`, never a URL or a title.
 */
export function popupTabNameV1(taken, prefix = "popup") {
	const names = taken instanceof Set ? taken : new Set(Array.isArray(taken) ? taken : []);
	const stem = typeof prefix === "string" && /^[a-z][a-z0-9-]*$/u.test(prefix) ? prefix : "popup";
	for (let index = 1; index <= MAX_AFTERMATH_NEW_TABS_V1 * 8; index += 1) {
		const name = `${stem}-${index}`;
		if (!names.has(name)) return name;
	}
	return undefined;
}

/** Statuses a popup entry may carry; `reason` says why it was not adopted. */
export const AFTERMATH_NEW_TAB_STATUSES_V1 = Object.freeze(["adopted", "needs-approval", "adoption-failed"]);
export const AFTERMATH_NEW_TAB_REASONS_V1 = Object.freeze(["lease", "quota", "name-exhausted", "group-failed", "attach-failed", "unexpected"]);

/**
 * HTTP status and redirect count for one navigation, from the network buffer.
 *
 * A redirect chain reuses one request id and produces one entry per hop, so the chain has
 * to be counted per request id: filtering by the final URL first would drop every earlier
 * hop and report a cross-URL redirect as zero. `redirected` is set on the hop that carried
 * `redirectResponse`, which is exactly one entry per redirect.
 */
export function documentStatusFromEntriesV1(entries, url) {
	if (!Array.isArray(entries) || typeof url !== "string" || url.length === 0) return {};
	const chains = new Map();
	for (const entry of entries) {
		if (entry?.resourceType !== "Document" || typeof entry.requestId !== "string") continue;
		const chain = chains.get(entry.requestId);
		if (chain === undefined) chains.set(entry.requestId, [entry]);
		else chain.push(entry);
	}
	// The navigation that reached `url` is the last chain whose final hop landed on it.
	let target;
	for (const chain of chains.values()) if (chain[chain.length - 1].url === url) target = chain;
	if (target === undefined) return {};
	const last = target[target.length - 1];
	const redirects = target.filter((entry) => entry.redirected === true).length;
	return {
		...(Number.isSafeInteger(last.status) ? { httpStatus: last.status } : {}),
		...(redirects > 0 ? { redirects } : {}),
	};
}

/**
 * Build the aftermath record.
 *
 * `newTabs` entries carry what the caller must act on: an adopted tab has its assigned
 * `tabName`; a refused or failed one says `needs-approval`/`adoption-failed`, why, and the
 * origin that would need a lease. `navigated` is true only when the document generation or
 * the URL actually changed.
 */
export function aftermathFromSignalsV1(signals = {}) {
	const from = typeof signals.from === "string" && signals.from.length > 0 ? signals.from : undefined;
	const url = typeof signals.url === "string" && signals.url.length > 0 ? signals.url : undefined;
	const navigated = signals.generationChanged === true || (from !== undefined && url !== undefined && from !== url);
	const errorPage = browserErrorPageV1(url);
	const newTabs = (Array.isArray(signals.newTabs) ? signals.newTabs : []).slice(0, MAX_AFTERMATH_NEW_TABS_V1).flatMap((tab) => {
		if (!Number.isSafeInteger(tab?.tabId) || tab.tabId < 0) return [];
		const origin = popupOriginV1(tab.url);
		const status = AFTERMATH_NEW_TAB_STATUSES_V1.includes(tab.status) ? tab.status : "needs-approval";
		const reason = AFTERMATH_NEW_TAB_REASONS_V1.includes(tab.reason) ? tab.reason : undefined;
		return [{
			tabId: tab.tabId,
			status,
			...(status !== "adopted" && reason !== undefined ? { reason } : {}),
			...(typeof tab.tabName === "string" && tab.tabName.length > 0 ? { tabName: tab.tabName } : {}),
			...(typeof tab.url === "string" && tab.url.length > 0 ? { url: tab.url.slice(0, 2_048) } : {}),
			// A popup the caller may not have still has to say which origin it is on,
			// otherwise the refusal cannot be acted on.
			...(status !== "adopted" && origin !== undefined ? { origin } : {}),
		}];
	});
	const httpStatus = Number.isSafeInteger(signals.httpStatus) && signals.httpStatus >= 100 && signals.httpStatus <= 599 ? signals.httpStatus : undefined;
	const redirects = Number.isSafeInteger(signals.redirects) && signals.redirects > 0 ? signals.redirects : undefined;
	return {
		navigated,
		...(from === undefined ? {} : { from }),
		...(url === undefined ? {} : { url }),
		...(httpStatus === undefined ? {} : { httpStatus }),
		...(redirects === undefined ? {} : { redirects }),
		...(errorPage === undefined ? {} : { errorPage }),
		...(signals.dialog === undefined ? {} : { dialog: signals.dialog }),
		...(signals.crashed === true ? { crashed: true } : {}),
		...(signals.challenge === undefined ? {} : { challenge: signals.challenge }),
		...(newTabs.length === 0 ? {} : { newTabs }),
	};
}