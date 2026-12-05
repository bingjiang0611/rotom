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
export function popupTabNameV1(taken) {
	const names = taken instanceof Set ? taken : new Set(Array.isArray(taken) ? taken : []);
	for (let index = 1; index <= MAX_AFTERMATH_NEW_TABS_V1 * 8; index += 1) {
		const name = `popup-${index}`;
		if (!names.has(name)) return name;
	}
	return undefined;
}

/**
 * Build the aftermath record.
 *
 * `newTabs` entries carry what the caller must act on: an adopted tab has its assigned
 * `tabName`, a refused one says `needs-approval` plus the origin that would need a lease.
 * `navigated` is true only when the document generation or the URL actually changed.
 */
export function aftermathFromSignalsV1(signals = {}) {
	const from = typeof signals.from === "string" && signals.from.length > 0 ? signals.from : undefined;
	const url = typeof signals.url === "string" && signals.url.length > 0 ? signals.url : undefined;
	const navigated = signals.generationChanged === true || (from !== undefined && url !== undefined && from !== url);
	const errorPage = browserErrorPageV1(url);
	const newTabs = (Array.isArray(signals.newTabs) ? signals.newTabs : []).slice(0, MAX_AFTERMATH_NEW_TABS_V1).flatMap((tab) => {
		if (!Number.isSafeInteger(tab?.tabId) || tab.tabId < 0) return [];
		const origin = popupOriginV1(tab.url);
		const status = tab.status === "adopted" ? "adopted" : "needs-approval";
		return [{
			tabId: tab.tabId,
			status,
			...(typeof tab.tabName === "string" && tab.tabName.length > 0 ? { tabName: tab.tabName } : {}),
			...(typeof tab.url === "string" && tab.url.length > 0 ? { url: tab.url.slice(0, 2_048) } : {}),
			...(status === "needs-approval" && origin !== undefined ? { origin } : {}),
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