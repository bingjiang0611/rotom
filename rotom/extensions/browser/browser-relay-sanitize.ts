// Sanitizers for everything the relay reports back that is not a raw page dump:
// observations, interaction effects, dialog state and expectation outcomes.
//
// These values are page-adjacent, so every field is length-bounded and control characters
// are stripped; an unknown shape fails closed instead of being reported as weaker evidence.
import { BROWSER_DIALOG_TYPES_V1, MAX_MODEL_NODES, browserActionDigestV1, canonicalBrowserUrlV1, record, safeDisplayUrlV1, safeModelTextV1, safeString } from "./browser-relay.ts";

export interface BrowserObservationNodeV1 {
	ref: string;
	role: string;
	name: string;
	states?: readonly string[];
}

export interface BrowserObservationV1 {
	schemaVersion: 1;
	kind: "rotom-browser-observation";
	tabName: string;
	tabId: number;
	documentGeneration: number;
	observationEpoch: number;
	url: string;
	origin: string;
	title: string;
	status: "loading" | "complete";
	nodes: BrowserObservationNodeV1[];
	truncated: boolean;
	contentCoverage: "rendered-dom" | "scroll-end";
	contentComplete: boolean;
	visibilityState?: "visible" | "hidden";
	omittedUnchangedTextNodes?: number;
	textBaselineEpoch?: number;
	scanSteps?: number;
	scannedContainers?: number;
	scrolledContainers?: number;
	selection?: { text?: string; role?: string; sourceNodes: number; scannedAxNodes: number; scanTruncated: boolean; matchesTruncated: boolean };
	digest: string;
}

/** Kinds the relay may report after a document change. */
export const BROWSER_CHALLENGE_KINDS_V1 = ["non-interactive", "interactive", "block"] as const;
export const BROWSER_CHALLENGE_STATUSES_V1 = ["pending", "cleared", "needs-human", "blocked"] as const;

export interface BrowserChallengeV1 {
	kind: (typeof BROWSER_CHALLENGE_KINDS_V1)[number];
	provider: string;
	status: (typeof BROWSER_CHALLENGE_STATUSES_V1)[number];
	reason?: string;
	url?: string;
	title?: string;
	waitedMs?: number;
	/** What the model should do next; derived here so every path tells the same story. */
	advice: string;
}

const CHALLENGE_ADVICE_V1: Record<string, string> = {
	"non-interactive:cleared": "The JavaScript shield cleared itself; the URL above is the page you asked for.",
	"non-interactive:pending": "A JavaScript bot shield is still running. Keep polling with snapshot_visible or wait; do not repeat the action that triggered it.",
	"interactive:needs-human": "An interactive human check is waiting in this tab. Stop and ask the user to complete it, then continue read-only; never try to solve it.",
	"block:blocked": "The host answered with a hard block page. Retrying cannot succeed; report it to the user and stop.",
};

/** Statuses each kind may carry: a block cannot claim to have cleared itself. */
const CHALLENGE_STATUSES_BY_KIND_V1: Record<string, readonly string[]> = {
	"non-interactive": ["pending", "cleared"],
	interactive: ["needs-human"],
	block: ["blocked"],
};

/**
 * A challenge report from the relay. Anything malformed is rejected instead of being shown
 * as a weaker claim; the fields are page-adjacent, so they stay bounded and unquoted.
 */
export function sanitizeBrowserChallengeV1(value: unknown): BrowserChallengeV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value)) throw new Error("browser challenge 无效；请重载 Chrome 扩展");
	const kind = BROWSER_CHALLENGE_KINDS_V1.find((candidate) => candidate === value.kind);
	const status = BROWSER_CHALLENGE_STATUSES_V1.find((candidate) => candidate === value.status);
	if (!kind || !status) throw new Error("browser challenge kind/status 无效；请重载 Chrome 扩展");
	const provider = safeModelTextV1(typeof value.provider === "string" ? value.provider : "unknown", 64) || "unknown";
	const reason = value.reason === undefined ? undefined : safeModelTextV1(value.reason, 32);
	let url: string | undefined;
	if (typeof value.url === "string" && value.url.length > 0) {
		try { url = safeDisplayUrlV1(canonicalBrowserUrlV1(value.url)); }
		catch { url = undefined; }
	}
	const title = value.title === undefined ? undefined : safeModelTextV1(value.title, 256);
	const waitedMs = value.waitedMs === undefined ? undefined : (Number.isSafeInteger(value.waitedMs) && (value.waitedMs as number) >= 0 && (value.waitedMs as number) <= 300_000 ? value.waitedMs as number : undefined);
	if (value.waitedMs !== undefined && waitedMs === undefined) throw new Error("browser challenge waitedMs 无效");
	if (!CHALLENGE_STATUSES_BY_KIND_V1[kind].includes(status)) throw new Error(`browser challenge status ${status} 不适用于 ${kind}`);
	const advice = CHALLENGE_ADVICE_V1[`${kind}:${status}`];
	return {
		kind,
		provider,
		status,
		...(reason ? { reason } : {}),
		...(url === undefined ? {} : { url }),
		...(title ? { title } : {}),
		...(waitedMs === undefined ? {} : { waitedMs }),
		advice,
	};
}

export function sanitizeBrowserObservationV1(value: unknown): BrowserObservationV1 {
	if (!record(value) || value.schemaVersion !== 1 || value.kind !== "rotom-browser-observation") throw new Error("browser observation schema 无效");
	const tabName = safeString(value.tabName, "tabName", 128);
	if (!Number.isSafeInteger(value.tabId) || (value.tabId as number) < 0) throw new Error("browser observation tabId 无效");
	if (!Number.isSafeInteger(value.documentGeneration) || (value.documentGeneration as number) < 1) throw new Error("browser observation documentGeneration 无效");
	if (!Number.isSafeInteger(value.observationEpoch) || (value.observationEpoch as number) < 1) throw new Error("browser observation observationEpoch 无效；请重载 Chrome 扩展");
	const canonicalUrl = canonicalBrowserUrlV1(value.url);
	const status = value.status === "loading" || value.status === "complete" ? value.status : undefined;
	if (!status || !Array.isArray(value.nodes)) throw new Error("browser observation status/nodes 无效");
	const contentCoverage = value.contentCoverage === "rendered-dom" || value.contentCoverage === "scroll-end" ? value.contentCoverage : undefined;
	if (!contentCoverage || typeof value.contentComplete !== "boolean") throw new Error("browser observation coverage 无效；请重载 Chrome 扩展");
	if (value.contentComplete === true && contentCoverage !== "scroll-end") throw new Error("browser observation complete 缺少 scroll-end 证据");
	const hasTextDelta = value.omittedUnchangedTextNodes !== undefined || value.textBaselineEpoch !== undefined;
	if (hasTextDelta && (!Number.isSafeInteger(value.omittedUnchangedTextNodes) || (value.omittedUnchangedTextNodes as number) < 1
		|| !Number.isSafeInteger(value.textBaselineEpoch) || (value.textBaselineEpoch as number) < 1 || (value.textBaselineEpoch as number) >= (value.observationEpoch as number)
		|| contentCoverage !== "rendered-dom" || value.contentComplete !== false)) throw new Error("browser observation text delta 无效");
	const visibilityState = value.visibilityState === "visible" || value.visibilityState === "hidden" ? value.visibilityState : undefined;
	if (value.visibilityState !== undefined && visibilityState === undefined) throw new Error("browser observation visibilityState 无效；请重载 Chrome 扩展");
	const scanSteps = value.scanSteps === undefined ? undefined : (Number.isSafeInteger(value.scanSteps) && (value.scanSteps as number) >= 0 ? value.scanSteps as number : undefined);
	const scannedContainers = value.scannedContainers === undefined ? undefined : (Number.isSafeInteger(value.scannedContainers) && (value.scannedContainers as number) >= 0 ? value.scannedContainers as number : undefined);
	const scrolledContainers = value.scrolledContainers === undefined ? undefined : (Number.isSafeInteger(value.scrolledContainers) && (value.scrolledContainers as number) >= 0 ? value.scrolledContainers as number : undefined);
	if ((value.scanSteps !== undefined && scanSteps === undefined) || (value.scannedContainers !== undefined && scannedContainers === undefined) || (value.scrolledContainers !== undefined && scrolledContainers === undefined)) throw new Error("browser observation scan evidence 无效");
	let selection: BrowserObservationV1["selection"];
	if (value.selection !== undefined) {
		const query = value.selection;
		if (!record(query) || (query.text === undefined && query.role === undefined)
			|| !Number.isSafeInteger(query.sourceNodes) || (query.sourceNodes as number) < value.nodes.length
			|| !Number.isSafeInteger(query.scannedAxNodes) || (query.scannedAxNodes as number) < 0
			|| typeof query.scanTruncated !== "boolean" || typeof query.matchesTruncated !== "boolean"
			|| ((query.scanTruncated || query.matchesTruncated) && value.truncated !== true)
			|| contentCoverage !== "rendered-dom" || value.contentComplete !== false || hasTextDelta) throw new Error("browser observation selection evidence 无效");
		for (const [key, max] of [["text", 256], ["role", 128]] as const) {
			const input = query[key];
			if (input !== undefined && (typeof input !== "string" || input.length < 1 || input.length > max || input.includes("\0"))) throw new Error(`browser observation selection.${key} 无效`);
		}
		selection = { ...(query.text === undefined ? {} : { text: query.text as string }), ...(query.role === undefined ? {} : { role: query.role as string }),
			sourceNodes: query.sourceNodes as number, scannedAxNodes: query.scannedAxNodes as number, scanTruncated: query.scanTruncated,
			matchesTruncated: query.matchesTruncated || value.nodes.length > MAX_MODEL_NODES };
	}
	const nodes = value.nodes.slice(0, MAX_MODEL_NODES).map((node, index) => {
		if (!record(node)) throw new Error(`browser observation node ${index} 无效`);
		const ref = safeString(node.ref, `node[${index}].ref`, 128);
		const role = safeModelTextV1(node.role, 128);
		const name = safeModelTextV1(node.name, 1_024);
		const states = Array.isArray(node.states) ? node.states.slice(0, 16).map((item) => safeModelTextV1(item, 128)).filter(Boolean) : [];
		return { ref, role, name, ...(states.length ? { states } : {}) };
	});
	const publicValue = {
		schemaVersion: 1 as const,
		kind: "rotom-browser-observation" as const,
		tabName,
		tabId: value.tabId as number,
		documentGeneration: value.documentGeneration as number,
		observationEpoch: value.observationEpoch as number,
		url: safeDisplayUrlV1(canonicalUrl),
		origin: new URL(canonicalUrl).origin,
		title: safeModelTextV1(value.title, 1_024),
		status,
		nodes,
		truncated: value.truncated === true || value.nodes.length > MAX_MODEL_NODES,
		contentCoverage,
		contentComplete: value.contentComplete === true && value.truncated !== true && value.nodes.length <= MAX_MODEL_NODES,
		...(hasTextDelta ? { omittedUnchangedTextNodes: value.omittedUnchangedTextNodes as number, textBaselineEpoch: value.textBaselineEpoch as number } : {}),
		...(visibilityState === undefined ? {} : { visibilityState }),
		...(scanSteps === undefined ? {} : { scanSteps }),
		...(scannedContainers === undefined ? {} : { scannedContainers }),
		...(scrolledContainers === undefined ? {} : { scrolledContainers }),
		...(selection ? { selection } : {}),
	};
	return { ...publicValue, digest: browserActionDigestV1(publicValue) };
}

// effect 里有一部分字段源于页面（hit 节点名、目标状态迁移），跟 observation node 一样
// 只限制长度并清理控制字符，不扫描或替换凭据形状文本。形状越界则 fail closed——那说明 extension 与
// 宣告的 protocol revision 不一致，不应静默当成普通结果。
const MAX_EFFECT_KEYS = 16;
const MAX_EFFECT_ITEMS = 16;

function sanitizeEffectLeafV1(value: unknown, depth: number): unknown {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") { if (!Number.isFinite(value)) throw new Error("browser interaction effect 含非有限数字"); return value; }
	if (typeof value === "string") return safeModelTextV1(value, 256);
	if (Array.isArray(value)) {
		if (value.length > MAX_EFFECT_ITEMS) throw new Error("browser interaction effect 数组超限");
		return value.map((item) => sanitizeEffectLeafV1(item, depth));
	}
	if (record(value)) {
		// Date、Map 之类宿主对象的 own keys 为空，静默归一会把它们平成 `{}`，把契约漂移伪装成空证据。
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) throw new Error("browser interaction effect 含非 plain object");
		if (depth <= 0) throw new Error("browser interaction effect 嵌套过深");
		const keys = Object.keys(value);
		if (keys.length > MAX_EFFECT_KEYS) throw new Error("browser interaction effect 字段过多");
		const result: Record<string, unknown> = {};
		for (const key of keys) {
			if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/u.test(key)) throw new Error("browser interaction effect 字段名无效");
			result[key] = sanitizeEffectLeafV1(value[key], depth - 1);
		}
		return result;
	}
	throw new Error("browser interaction effect 含不可读取的值");
}

export function sanitizeBrowserInteractionEffectV1(value: unknown): Record<string, unknown> {
	if (!record(value)) throw new Error("browser interaction effect 无效");
	return sanitizeEffectLeafV1(value, 2) as Record<string, unknown>;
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

/** A tab that is suspended by an open JS dialog: nothing was dispatched. */
export interface BrowserDialogBlockingV1 {
	kind: "dialog-blocking";
	tabName?: string;
	dialog: { tabId: number; type: (typeof BROWSER_DIALOG_TYPES_V1)[number]; message: string; defaultPrompt?: string; sensitive?: boolean; openedAt?: number };
}

export function sanitizeBrowserDialogV1(value: unknown): BrowserDialogBlockingV1["dialog"] {
	if (!record(value)) throw new Error("dialog 信息无效");
	if (typeof value.type !== "string" || !BROWSER_DIALOG_TYPES_V1.includes(value.type as never)) throw new Error("dialog type 无效");
	if (!Number.isSafeInteger(value.tabId) || (value.tabId as number) < 0) throw new Error("dialog tabId 无效");
	return {
		tabId: value.tabId as number,
		type: value.type as BrowserDialogBlockingV1["dialog"]["type"],
		message: typeof value.message === "string" ? value.message.slice(0, 400) : "",
		...(typeof value.defaultPrompt === "string" ? { defaultPrompt: value.defaultPrompt.slice(0, 400) } : {}),
		...(value.sensitive === true ? { sensitive: true } : {}),
		...(Number.isSafeInteger(value.openedAt) ? { openedAt: value.openedAt as number } : {}),
	};
}

/** Recognize a dialog refusal in place of any operation result. */
export function dialogBlockingV1(value: unknown): BrowserDialogBlockingV1 | undefined {
	if (!record(value) || value.kind !== "dialog-blocking" || value.dialog === undefined) return undefined;
	return { kind: "dialog-blocking", ...(typeof value.tabName === "string" ? { tabName: value.tabName } : {}), dialog: sanitizeBrowserDialogV1(value.dialog) };
}

export function browserInteractionExpectationOutcomeV1(effect: Record<string, unknown> | undefined): "met" | "unmet" | "unknown" | undefined {
	const expectation = effect?.expectation;
	if (!record(expectation)) return undefined;
	return expectation.outcome === "met" || expectation.outcome === "unmet" ? expectation.outcome : "unknown";
}
