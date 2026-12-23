// Wire protocol base: revisions, capability names, operation/action tables, limits and
// the small helpers every sanitizer shares. Split out of the former single module; no
// behaviour changed, only these helpers became importable.
import { createHash } from "node:crypto";
import { browserRelaySocketPathV1 as platformRelaySocketPathV1 } from "./platform-paths.mjs";
export const BROWSER_RELAY_PROTOCOL_REVISION_V1 = 26 as const;

/** The relay can raise a card in the tab and wait for a human decision. */
export const BROWSER_HUMAN_INTERVENTION_CAPABILITY_V1 = "human-intervention-card" as const;

/** Decisions a human intervention can end in; `unavailable` means the card never appeared. */
export const BROWSER_HUMAN_DECISIONS_V1 = ["continue", "cancel", "timeout", "cancelled", "unavailable"] as const;
export const BROWSER_HUMAN_DEFAULT_WAIT_MS_V1 = 120_000;
export const BROWSER_HUMAN_MAX_WAIT_MS_V1 = 600_000;
export const BROWSER_RELAY_FULL_READ_CAPABILITY_V1 = "virtualized-frame-scroll" as const;
export const BROWSER_RELAY_MULTI_CLIENT_CAPABILITY_V1 = "multi-client-multiplex" as const;
export const BROWSER_RELAY_COORDINATE_CLICK_CAPABILITY_V1 = "coordinate-click" as const;
export const BROWSER_RELAY_TARGET_STATE_CAPABILITY_V1 = "interaction-target-state" as const;
export const BROWSER_RELAY_PAGE_ALERT_CAPABILITY_V1 = "page-alert-readback" as const;
export const BROWSER_RELAY_KEYPRESS_CAPABILITY_V1 = "targeted-keypress" as const;
export const BROWSER_RELAY_QUERY_CAPABILITY_V1 = "snapshot-query" as const;
/** Optional capability: required only by the operations that need it, so an
 *  extension that predates cross-agent transfer still serves everything else. */
export const BROWSER_RELAY_TRANSFER_CAPABILITY_V1 = "cross-agent-transfer" as const;
/** Pre-dispatch occlusion check for ref-bound actions (`force` skips it). */
export const BROWSER_RELAY_HIT_TEST_CAPABILITY_V1 = "occlusion-hit-test" as const;
/** Bot-challenge reports on open/navigate/interact and the `challengeWaitMs` budget. */
export const BROWSER_RELAY_CHALLENGE_CAPABILITY_V1 = "bot-challenge-detection" as const;
/**
 * How long a self-clearing JavaScript bot shield is waited out, in milliseconds.
 * Unset means the relay default; a value outside the range is a configuration error,
 * because silently clamping it would misreport the wait budget.
 */
export const ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1 = "ROTOM_BROWSER_CHALLENGE_WAIT_MS" as const;
export const MAX_BROWSER_CHALLENGE_WAIT_MS_V1 = 15_000 as const;

/** Challenge wait budget for this process; `undefined` means "use the relay default". */
export function browserChallengeWaitMsV1(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env[ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1];
	if (raw === undefined || raw.trim() === "") return undefined;
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 0 || value > MAX_BROWSER_CHALLENGE_WAIT_MS_V1) throw new Error(`${ROTOM_BROWSER_CHALLENGE_WAIT_ENV_V1} 必须是 0-${MAX_BROWSER_CHALLENGE_WAIT_MS_V1} 的整数毫秒`);
	return value;
}
export const BROWSER_MAIN_AGENT_ID_V1 = "main" as const;
/** Env vars a subagent process inherits so its relay session is attributable. */
export const ROTOM_BROWSER_AGENT_ID_ENV_V1 = "ROTOM_BROWSER_AGENT_ID" as const;
export const ROTOM_BROWSER_ROOT_SESSION_ENV_V1 = "ROTOM_BROWSER_ROOT_SESSION" as const;
export const ROTOM_BROWSER_LEASE_ENV_V1 = "ROTOM_BROWSER_LEASE" as const;
/** Interim lease knob until T9 reads keepTabs from the signed lease file. */
export const ROTOM_BROWSER_KEEP_TABS_ENV_V1 = "ROTOM_BROWSER_KEEP_TABS" as const;
const MAX_PRINCIPAL_TOKEN_CHARS = 512;

export interface BrowserPrincipalV1 {
	agentId: string;
	rootSessionId: string;
	leaseToken?: string;
	keepTabs?: boolean;
}

function principalTokenV1(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length < 1 || value.length > MAX_PRINCIPAL_TOKEN_CHARS || !/^[\x21-\x7e]+$/u.test(value)) throw new Error(`${name} 不是有界的可打印 ASCII token`);
	return value;
}

/**
 * Browser principal for this process. A subagent launcher sets the three env vars;
 * everything else is the main agent of its own Pi session.
 */
export function browserPrincipalV1(sessionId: string, overrides: Partial<BrowserPrincipalV1> = {}, env: NodeJS.ProcessEnv = process.env): BrowserPrincipalV1 {
	const agentId = overrides.agentId ?? (env[ROTOM_BROWSER_AGENT_ID_ENV_V1] || undefined) ?? BROWSER_MAIN_AGENT_ID_V1;
	const rootSessionId = overrides.rootSessionId ?? (env[ROTOM_BROWSER_ROOT_SESSION_ENV_V1] || undefined) ?? sessionId;
	const leaseToken = overrides.leaseToken ?? (env[ROTOM_BROWSER_LEASE_ENV_V1] || undefined);
	const keepTabs = overrides.keepTabs ?? env[ROTOM_BROWSER_KEEP_TABS_ENV_V1] === "1";
	return {
		agentId: principalTokenV1(agentId, "agentId"),
		rootSessionId: principalTokenV1(rootSessionId, "rootSessionId"),
		...(leaseToken === undefined ? {} : { leaseToken: principalTokenV1(leaseToken, "leaseToken") }),
		...(keepTabs ? { keepTabs: true } : {}),
	};
}

export const BROWSER_INSPECT_TOOL_V1 = "browser_inspect" as const;
/** How `open` places a new tab. */
export const BROWSER_OPEN_PLACEMENTS_V1 = ["background-tab", "agent-window"] as const;
export const BROWSER_INSPECT_OPERATIONS_V1 = ["open", "navigate", "discover", "claim", "transfer", "handoff", "tabs", "switch", "snapshot", "snapshot_visible", "read_full", "console", "network", "network_body", "extract", "wait_for", "screenshot", "wait", "close", "recover", "downloads", "request_human"] as const;
/** Levels `console` can filter on. */
export const BROWSER_CONSOLE_LEVELS_V1 = ["verbose", "info", "warning", "error"] as const;
export const BROWSER_CONSOLE_MAX_LIMIT_V1 = 200 as const;
export const BROWSER_CONSOLE_DEFAULT_LIMIT_V1 = 50 as const;
/** Resource types `network` can filter on (CDP spelling). */
export const BROWSER_NETWORK_RESOURCE_TYPES_V1 = ["Document", "Stylesheet", "Image", "Media", "Font", "Script", "TextTrack", "XHR", "Fetch", "Prefetch", "EventSource", "WebSocket", "Manifest", "SignedExchange", "Ping", "CSPViolationReport", "Other"] as const;
export const BROWSER_NETWORK_MAX_LIMIT_V1 = 200 as const;
export const BROWSER_NETWORK_DEFAULT_LIMIT_V1 = 50 as const;
/** How `navigate` moves within one tab when it is not given a URL. */
export const BROWSER_NAVIGATE_HISTORY_V1 = ["back", "forward", "reload"] as const;
export const BROWSER_INTERACT_TOOL_V1 = "browser_interact" as const;
export const BROWSER_INTERACT_OPERATIONS_V1 = ["execute"] as const;
export const BROWSER_INTERACTION_ACTIONS_V1 = ["click", "type", "scroll", "select", "keypress", "hover", "dblclick", "right_click", "drag", "upload", "dialog"] as const;

/** Dialog types the relay records; anything else is not trusted into the result. */
export const BROWSER_DIALOG_TYPES_V1 = ["alert", "confirm", "prompt", "beforeunload"] as const;
/** Longest accepted answer text for a `prompt` dialog. */
export const MAX_DIALOG_PROMPT_CHARS_V1 = 500;
/**
 * Every key the relay can press. Anything else is rejected locally: there is no
 * "send this raw string" path, and characters are never inserted with insertText.
 */
export const BROWSER_INTERACTION_KEYS_V1 = [
	..."abcdefghijklmnopqrstuvwxyz",
	..."0123456789",
	" ", "Enter", "Tab", "Escape", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown",
	"ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
	...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
] as const;
export const BROWSER_INTERACTION_MODIFIERS_V1 = ["Shift", "Control", "Alt", "Meta"] as const;
export type BrowserInteractionActionV1 = (typeof BROWSER_INTERACTION_ACTIONS_V1)[number];

export const MAX_WIRE_BYTES = 1024 * 1024;
/** Model-facing bound for a screenshot payload, before base64 decoding. */
export const MAX_MODEL_SCREENSHOT_BYTES = 768 * 1024;
/** Protocol bound for a screenshot payload; a full-page capture may reach it. */
export const MAX_RELAY_SCREENSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_MODEL_NODES = 1_000;
const MAX_STRING_BYTES = 4_096;

/** Socket location for this platform; macOS keeps the path older installs already use. */
export function browserRelaySocketPathV1(): string {
	return platformRelaySocketPathV1();
}

export function record(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function safeString(value: unknown, name: string, maxBytes = MAX_STRING_BYTES): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\0") || Buffer.byteLength(value, "utf8") > maxBytes) throw new Error(`${name} 不是有界非 NUL 字符串`);
	return value;
}

export function canonicalBrowserUrlV1(value: unknown): string {
	const input = safeString(value, "url", MAX_STRING_BYTES);
	const url = new URL(input);
	if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("browser relay 仅允许 http/https URL；本地 HTML 请通过本地 HTTP 服务访问，URL 错误不授权浏览器回退");
	if (url.username || url.password) throw new Error("browser relay URL 拒绝 userinfo");
	url.username = "";
	url.password = "";
	return url.href;
}

export function browserOriginV1(value: string): string {
	return new URL(canonicalBrowserUrlV1(value)).origin;
}

export function browserActionDigestV1(value: unknown): string {
	return createHash("sha256").update(stableJsonV1(value)).digest("hex");
}

export function stableJsonV1(value: unknown): string {
	if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJsonV1).join(",")}]`;
	if (!record(value)) throw new Error("browser digest 输入必须可序列化");
	return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJsonV1(value[key])}`).join(",")}}`;
}

export function safeDisplayUrlV1(value: string): string {
	try {
		const url = new URL(value);
		if (url.search) url.search = "?<redacted>";
		if (url.hash) url.hash = "#<redacted>";
		return url.href;
	} catch {
		return "[INVALID URL]";
	}
}

export function safeModelTextV1(value: unknown, maxBytes = 1_024): string {
	if (typeof value !== "string") return "";
	const bounded = Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
	return bounded.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
}
