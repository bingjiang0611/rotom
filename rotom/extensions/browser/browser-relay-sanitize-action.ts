// Action evidence: what one write caused, and what a person answered.
//
// Kept apart from the observation sanitizers because these two describe an event, not a page
// snapshot: the aftermath of a dispatched action, and the decision a human intervention came
// back with. Both are page-adjacent, so every field is still length-bounded and an unknown
// shape fails closed instead of being reported as weaker evidence.
import { BROWSER_HUMAN_DECISIONS_V1, canonicalBrowserUrlV1, record, safeDisplayUrlV1, safeModelTextV1 } from "./browser-relay.ts";
import { type BrowserChallengeV1, type BrowserDialogBlockingV1, sanitizeBrowserChallengeV1, sanitizeBrowserDialogV1 } from "./browser-relay-sanitize.ts";

export interface BrowserInteractionDiffV1 {
	baseline?: "previous" | "fresh";
	added: { ref: string; role: string; name: string; states?: string[] }[];
	removed: { ref: string; role: string; name: string; states?: string[] }[];
	changed: { ref: string; role: string; name: string; states?: string[] }[];
	truncated: boolean;
	documentStatus: { navigated: boolean; url?: string; httpStatus?: number; redirects?: number };
}

function sanitizeInteractionDiffNodesV1(value: unknown, label: string) {
	if (!Array.isArray(value) || value.length > 20) throw new Error(`browser interaction diff.${label} 无效`);
	return value.map((node, index) => {
		if (!record(node)) throw new Error(`browser interaction diff.${label}[${index}] 无效`);
		const ref = typeof node.ref === "string" && node.ref.length > 0 ? node.ref.slice(0, 128) : (() => { throw new Error(`browser interaction diff.${label}[${index}].ref 无效`); })();
		const states = Array.isArray(node.states) ? node.states.slice(0, 8).map((item) => safeModelTextV1(item, 128)).filter(Boolean) : [];
		return { ref, role: safeModelTextV1(node.role, 128), name: safeModelTextV1(node.name, 1_024), ...(states.length ? { states } : {}) };
	});
}

/** Compact inline DOM-change summary returned with a successful interaction. */
export function sanitizeBrowserInteractionDiffV1(value: unknown): BrowserInteractionDiffV1 {
	if (!record(value)) throw new Error("browser interaction diff 无效");
	const status = record(value.documentStatus) ? value.documentStatus : undefined;
	if (status === undefined || typeof status.navigated !== "boolean") throw new Error("browser interaction diff.documentStatus 无效");
	const url = typeof status.url === "string" && status.url.length > 0 ? (() => { try { return safeDisplayUrlV1(canonicalBrowserUrlV1(status.url)); } catch { return undefined; } })() : undefined;
	const httpStatus = Number.isSafeInteger(status.httpStatus) && (status.httpStatus as number) >= 100 && (status.httpStatus as number) <= 599 ? status.httpStatus as number : undefined;
	const redirects = Number.isSafeInteger(status.redirects) && (status.redirects as number) > 0 ? status.redirects as number : undefined;
	return {
		...(value.baseline === "previous" || value.baseline === "fresh" ? { baseline: value.baseline } : {}),
		added: sanitizeInteractionDiffNodesV1(value.added, "added"),
		removed: sanitizeInteractionDiffNodesV1(value.removed, "removed"),
		changed: sanitizeInteractionDiffNodesV1(value.changed, "changed"),
		truncated: value.truncated === true,
		documentStatus: { navigated: status.navigated, ...(url === undefined ? {} : { url }), ...(httpStatus === undefined ? {} : { httpStatus }), ...(redirects === undefined ? {} : { redirects }) },
	};
}

export interface BrowserAftermathV1 {
	navigated: boolean;
	from?: string;
	url?: string;
	httpStatus?: number;
	redirects?: number;
	errorPage?: { kind: string; url: string };
	dialog?: BrowserDialogBlockingV1["dialog"];
	crashed?: true;
	challenge?: BrowserChallengeV1;
	newTabs?: { tabId: number; status: "adopted" | "needs-approval" | "adoption-failed"; reason?: "lease" | "quota" | "name-exhausted" | "group-failed" | "attach-failed" | "unexpected"; tabName?: string; url?: string; origin?: string }[];
}

/**
 * What one action actually caused. Every field is optional except `navigated`, because the
 * relay omits what it could not observe instead of reporting a zero; an unknown status is
 * therefore absent, not `0`, and the caller must not read that as success.
 */
export function sanitizeBrowserAftermathV1(value: unknown): BrowserAftermathV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value) || typeof value.navigated !== "boolean") throw new Error("browser aftermath 无效");
	const displayUrl = (candidate: unknown): string | undefined => {
		if (typeof candidate !== "string" || candidate.length === 0) return undefined;
		try { return safeDisplayUrlV1(canonicalBrowserUrlV1(candidate)); }
		catch { return undefined; }
	};
	const boundedUrl = (candidate: unknown, max: number): string | undefined => typeof candidate === "string" && candidate.length > 0 ? candidate.slice(0, max) : undefined;
	const errorPage = record(value.errorPage)
		? (() => {
			const url = boundedUrl(value.errorPage.url, 2_048);
			const kind = typeof value.errorPage.kind === "string" ? value.errorPage.kind.slice(0, 32) : undefined;
			return kind !== undefined && url !== undefined ? { kind, url } : undefined;
		})()
		: undefined;
	const httpStatus = Number.isSafeInteger(value.httpStatus) && (value.httpStatus as number) >= 100 && (value.httpStatus as number) <= 599 ? value.httpStatus as number : undefined;
	const redirects = Number.isSafeInteger(value.redirects) && (value.redirects as number) > 0 ? value.redirects as number : undefined;
	const newTabs = Array.isArray(value.newTabs)
		? value.newTabs.slice(0, 8).flatMap((tab) => {
			if (!record(tab) || !Number.isSafeInteger(tab.tabId) || (tab.tabId as number) < 0) return [];
			const status = tab.status === "adopted" || tab.status === "needs-approval" || tab.status === "adoption-failed" ? tab.status : undefined;
			if (status === undefined) return [];
			const reason = tab.reason === "lease" || tab.reason === "quota" || tab.reason === "name-exhausted" || tab.reason === "group-failed" || tab.reason === "attach-failed" || tab.reason === "unexpected" ? tab.reason : undefined;
			const tabName = typeof tab.tabName === "string" && /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/u.test(tab.tabName) ? tab.tabName : undefined;
			return [{
				tabId: tab.tabId as number,
				status,
				...(status !== "adopted" && reason !== undefined ? { reason } : {}),
				...(tabName === undefined ? {} : { tabName }),
				...(displayUrl(tab.url) === undefined && boundedUrl(tab.url, 2_048) === undefined ? {} : { url: displayUrl(tab.url) ?? boundedUrl(tab.url, 2_048)! }),
				...(typeof tab.origin === "string" && tab.origin.length > 0 ? { origin: tab.origin.slice(0, 256) } : {}),
			}];
		})
		: undefined;
	return {
		navigated: value.navigated,
		...(displayUrl(value.from) === undefined ? {} : { from: displayUrl(value.from)! }),
		...(displayUrl(value.url) === undefined ? {} : { url: displayUrl(value.url)! }),
		...(httpStatus === undefined ? {} : { httpStatus }),
		...(redirects === undefined ? {} : { redirects }),
		...(errorPage === undefined ? {} : { errorPage }),
		...(record(value.dialog) ? { dialog: sanitizeBrowserDialogV1(value.dialog) } : {}),
		...(value.crashed === true ? { crashed: true as const } : {}),
		...(value.challenge === undefined ? {} : { challenge: sanitizeBrowserChallengeV1(value.challenge) }),
		...(newTabs === undefined || newTabs.length === 0 ? {} : { newTabs }),
	};
}

export interface BrowserHumanInterventionV1 {
	decision: (typeof BROWSER_HUMAN_DECISIONS_V1)[number];
	origin?: string;
	reason?: string;
	waitedMs?: number;
	installations?: number;
}

/**
 * What the human answered. `unavailable` is a real outcome (the card never appeared, e.g. a
 * frozen tab) and must not be reported as `cancel`: nobody decided anything.
 */
export function sanitizeHumanInterventionV1(value: unknown): BrowserHumanInterventionV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value) || value.kind !== "rotom-browser-human-intervention") throw new Error("browser human intervention 无效");
	const decision = BROWSER_HUMAN_DECISIONS_V1.find((candidate) => candidate === value.decision);
	if (decision === undefined) throw new Error("browser human intervention decision 无效");
	const origin = typeof value.origin === "string" && /^https?:\/\//u.test(value.origin) ? value.origin.slice(0, 256) : undefined;
	const reason = typeof value.reason === "string" && value.reason.length > 0 ? value.reason.slice(0, 280) : undefined;
	const waitedMs = Number.isSafeInteger(value.waitedMs) && (value.waitedMs as number) >= 0 ? value.waitedMs as number : undefined;
	const installations = Number.isSafeInteger(value.installations) && (value.installations as number) >= 0 ? value.installations as number : undefined;
	return {
		decision,
		...(origin === undefined ? {} : { origin }),
		...(reason === undefined ? {} : { reason }),
		...(waitedMs === undefined ? {} : { waitedMs }),
		...(installations === undefined ? {} : { installations }),
	};
}
