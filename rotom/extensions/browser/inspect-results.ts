// Turning a relay observation into a tool page: one place decides what the model is told
// about pagination and about the two claims that ride along (challenge and aftermath).
//
// Extracted from the inspect executor so that file stays a dispatch table: every read path
// (open, claim, switch, navigate, interact aftermath...) must answer these questions the same
// way, and having one factory makes that visible.
import { browserResult, safeInteger, safeString } from "./tool-results.ts";
import { relayClientTimeoutMs } from "./chrome-extension/relay-deadline.js";
import { dialogBlockingV1, sanitizeBrowserObservationV1, sanitizeBrowserChallengeV1 } from "./browser-relay-sanitize.ts";
import { sanitizeBrowserAftermathV1 } from "./browser-relay-sanitize-action.ts";
import type { BrowserObservationV1 } from "./browser-relay-sanitize.ts";

/** Fields that only belong to some operations. Harmless defaults are ignored; anything else gets an exact removal list. */
const INSPECT_FIELD_OPERATIONS_V1: Record<string, readonly string[]> = {
	url: ["open", "navigate"], placement: ["open"], history: ["navigate"], tabId: ["claim"], toAgentId: ["transfer"],
	level: ["console"], pattern: ["console", "network"], sinceCursor: ["console", "network"], failedOnly: ["network"], resourceType: ["network"], requestId: ["network_body"],
	text: ["snapshot_visible", "wait_for"], role: ["snapshot_visible"], scope: ["snapshot_visible"], diff: ["snapshot_visible"], context: ["snapshot_visible"],
	cursor: ["snapshot", "snapshot_visible", "read_full"], status: ["wait"], all: ["close"], reason: ["request_human"],
	extract: ["extract"], selector: ["extract", "wait_for"], waitState: ["wait_for"], timeoutMs: ["navigate", "wait", "request_human", "wait_for"],
};
function harmlessInspectDefaultV1(value: unknown) {
	return value === undefined || value === null || value === false || value === "" || (Array.isArray(value) && value.length === 0);
}
/** Drop empty/false defaults aimed at other operations; reject real cross-operation fields by exact name. */
export function pruneIrrelevantInspectFieldsV1(rawParams: unknown, operation: string) {
	const params = { ...(rawParams as Record<string, unknown>) };
	const unexpected: string[] = [];
	for (const [field, operations] of Object.entries(INSPECT_FIELD_OPERATIONS_V1)) {
		if (params[field] === undefined || operations.includes(operation)) continue;
		if (harmlessInspectDefaultV1(params[field])) { delete params[field]; continue; }
		unexpected.push(field);
	}
	if (unexpected.length > 0) {
		const message = unexpected.length === 1 && unexpected[0] === "cursor"
			? "cursor 仅允许 snapshot、snapshot_visible 或 read_full；请移除字段 cursor"
			: unexpected.length === 1 && unexpected[0] === "history"
				? "history 仅允许 navigate；请移除字段 history"
				: `browser_inspect operation=${operation} 不接受字段 ${unexpected.join(", ")}；请只移除这些字段后重试`;
		throw new Error(message);
	}
	return params;
}

export interface SnapshotResultDepsV1 {
	/** Owner check; every result is a claim about a tab this agent still owns. */
	assertOwner(): void;
	/** Pagination baseline: a paged read means the next interaction needs a full readback. */
	clearBaselines(): void;
	makeSnapshotPage(fresh: BrowserObservationV1 | undefined, limit: number, cursor?: string): Record<string, unknown>;
}

export function makeSnapshotResultV1(deps: SnapshotResultDepsV1) {
	return (value: unknown, limit: number, cursor?: string, challenge?: ReturnType<typeof sanitizeBrowserChallengeV1>, aftermath?: ReturnType<typeof sanitizeBrowserAftermathV1>, extras?: Record<string, unknown>) => {
		deps.assertOwner();
		const blocked = dialogBlockingV1(value);
		if (blocked)
			return browserResult(blocked);
		// Explicit reads can be paginated; never assume their omitted pages
		// reached the model. Start the next interaction with a full readback.
		deps.clearBaselines();
		// `undefined` is the cursor continuation: no fresh observation by design.
		const page = deps.makeSnapshotPage(value === undefined ? undefined : sanitizeBrowserObservationV1(value), limit, cursor);
		return browserResult({ ...page, ...(challenge === undefined ? {} : { challenge }), ...(aftermath === undefined ? {} : { aftermath }), ...(extras ?? {}) });
	};
}

export interface ReadOutcomeV1 {
	blocked?: Record<string, unknown>;
	observation?: BrowserObservationV1;
	challenge?: ReturnType<typeof sanitizeBrowserChallengeV1>;
	aftermath?: ReturnType<typeof sanitizeBrowserAftermathV1>;
}

/**
 * A suspended tab refuses before dispatching, so a refusal can arrive in place of any
 * observation. Narrowing here keeps every caller honest: it either gets a validated
 * observation or the structured refusal, never a schema error.
 */
export function readOutcomeV1(value: unknown): ReadOutcomeV1 {
	const blocked = dialogBlockingV1(value);
	if (blocked !== undefined)
		return { blocked: blocked as Record<string, unknown> };
	// A challenge report rides on the same response; it is a separate claim about the
	// page and is validated on its own so a malformed one cannot hide the observation.
	return {
		observation: sanitizeBrowserObservationV1(value),
		challenge: sanitizeBrowserChallengeV1(value !== null && typeof value === "object" ? (value as Record<string, unknown>).challenge : undefined),
		aftermath: sanitizeBrowserAftermathV1(value !== null && typeof value === "object" ? (value as Record<string, unknown>).aftermath : undefined),
	};
}

export async function runExtendedInspectOperationV1(
	operation: string,
	params: Record<string, unknown>,
	deps: {
		relayClient: { request: (type: string, payload: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number }) => Promise<unknown> };
		tabName: string | undefined;
		signal: AbortSignal | undefined;
		boundedResult: (value: unknown) => unknown;
	},
): Promise<unknown | undefined> {
	const { relayClient, tabName, signal, boundedResult } = deps;
	if (operation !== "network_body" && operation !== "extract" && operation !== "wait_for") return undefined;
if (operation === "network_body") {
	const requestId = safeString(params.requestId, "requestId", 256);
	if (requestId === undefined) throw new Error("network_body 需要 requestId");
	const raw = await relayClient.request("devtools", { tabName, devtools: "network_body", requestId }, { signal, timeoutMs: relayClientTimeoutMs("network_body", {}) });
	return boundedResult(raw);
}
if (operation === "extract") {
	const kind = params.extract;
	if (!["table", "forms", "links", "list"].includes(kind as string)) throw new Error("extract 需要 table/forms/links/list");
	const selector = params.selector === undefined ? undefined : safeString(params.selector, "selector", 256);
	if (params.selector !== undefined && selector === undefined) throw new Error("extract selector 无效");
	const raw = await relayClient.request("extract", { tabName, extract: kind, ...(selector === undefined ? {} : { selector }) }, { signal, timeoutMs: relayClientTimeoutMs("extract", {}) });
	return boundedResult(raw);
}
if (operation === "wait_for") {
	const waitState = params.waitState === undefined ? "visible" : params.waitState;
	if (!["visible", "hidden", "text", "gone", "ready"].includes(waitState as string)) throw new Error("wait_for state 无效");
	const selector = params.selector === undefined ? undefined : safeString(params.selector, "selector", 256);
	if (params.selector !== undefined && selector === undefined) throw new Error("wait_for selector 无效");
	const waitText = params.text === undefined ? undefined : safeString(params.text, "text", 512);
	if (params.text !== undefined && waitText === undefined) throw new Error("wait_for text 无效");
	if ((waitState === "visible" || waitState === "hidden") && selector === undefined) throw new Error("wait_for visible/hidden 需要 selector");
	if ((waitState === "text" || waitState === "gone") && waitText === undefined) throw new Error("wait_for text/gone 需要 text");
	const timeoutMs = params.timeoutMs === undefined ? 5000 : safeInteger(params.timeoutMs, "timeoutMs", 0, 30000);
	const raw = await relayClient.request("wait_for", { tabName, waitState, ...(selector === undefined ? {} : { selector }), ...(waitText === undefined ? {} : { text: waitText }), timeoutMs }, { signal, timeoutMs: relayClientTimeoutMs("wait_for", { timeoutMs }) });
	return boundedResult(raw);
}
}
