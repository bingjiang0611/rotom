// Third-party extension overlays that take the debugger down with them.
//
// Password managers (1Password, Bitwarden, LastPass) inject `chrome-extension://` iframes
// and popovers into ordinary pages. When Chrome refuses such an in-page extension URL while
// the relay's debugger session is busy, the command fails and the session detaches — a
// daily occurrence that has nothing to do with the page or with the agent's action.
//
// The recovery is deliberately narrow:
//   - it runs only after an error that matches one of the known interception messages;
//   - it removes only nodes that are provably password-manager injected (a known extension
//     origin, or a Bitwarden-specific id/class), never normal page content;
//   - it returns what it removed so the outcome can be reported;
//   - the tab is re-attached in place, and the failed write is never replayed.

/** Extension origins of the password managers the relay knows how to clean up. */
export const PASSWORD_MANAGER_EXTENSION_IDS_V1 = Object.freeze([
	"aeblfdkhhhdcdjpifhhbdiojplfjncoa", // 1Password
	"nngceckbapebfimnlniiiahkandclblb", // Bitwarden
	"hdokiejnpimakedhajhdlcegeplioahd", // LastPass
	"fdjamakpfbbddfjaooikfcpapjohcfmg", // Dashlane
]);

/** Chrome errors that mean "a foreign extension got in the way of this command". */
const INTERCEPTION_PATTERNS_V1 = Object.freeze([
	/cannot access a chrome-extension:\/\//iu,
	/detached while handling command/iu,
	/chrome-extension:\/\/[a-p]{32}/iu,
]);

const MAX_REMOVED = 10;
const MAX_DESCRIPTION_CHARS = 120;

export function foreignExtensionInterventionV1(message) {
	if (typeof message !== "string" || message.length === 0) return false;
	return INTERCEPTION_PATTERNS_V1.some((pattern) => pattern.test(message));
}

/**
 * Page-side cleanup. Dependency-free because it is serialized into the tab's isolated
 * world; the allowed hosts are the only argument and the return value is bounded.
 */
export function removePasswordManagerOverlaysV1(hosts) {
	const allowed = Array.isArray(hosts) ? hosts.filter((host) => typeof host === "string" && /^[a-p]{32}$/u.test(host)) : [];
	const injectedByHost = (value) => typeof value === "string" && allowed.some((host) => value.toLowerCase().includes(`chrome-extension://${host}`));
	const removed = [];
	for (const element of Array.from(document.querySelectorAll("iframe, [id], [class]"))) {
		const source = element.getAttribute?.("src") ?? "";
		const id = typeof element.id === "string" ? element.id : "";
		const className = typeof element.className === "string" ? element.className : "";
		// The Bitwarden manual popover host has no extension src once it is mounted, so the
		// component's own identity is the only signal; nothing generic is matched.
		const bitwardenHost = /bitwarden/iu.test(id) || /bitwarden/iu.test(className);
		if (!injectedByHost(source) && !bitwardenHost) continue;
		element.remove();
		removed.push((source || id || className).slice(0, 120));
		if (removed.length >= 10) break;
	}
	return removed;
}

/** Bounded, non-echoing summary for the result; a removed `chrome-extension://` URL is not a secret. */
export function overlayCleanupRecordV1(removed) {
	if (!Array.isArray(removed)) return undefined;
	const entries = removed.filter((value) => typeof value === "string" && value.length > 0).slice(0, MAX_REMOVED).map((value) => value.slice(0, MAX_DESCRIPTION_CHARS));
	if (entries.length === 0) return undefined;
	return { removed: entries.length, origins: [...new Set(entries)].slice(0, MAX_REMOVED) };
}