import { BROWSER_INSPECT_TOOL_V1, BROWSER_INTERACT_TOOL_V1, BROWSER_INSPECT_OPERATIONS_V1, BROWSER_OPEN_PLACEMENTS_V1, BROWSER_NAVIGATE_HISTORY_V1, BROWSER_CONSOLE_LEVELS_V1, BROWSER_NETWORK_RESOURCE_TYPES_V1 } from "./browser-relay.ts";
import { BROWSER_SHARED_PROMPT_GUIDELINES } from "./tool-contract.ts";
import { Type, StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BrowserRuntimeV1 } from "./browser-runtime.ts";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { executeBrowserInspectV1 } from "./inspect-execute.ts";
import { executeBrowserInteractionV1 } from "./interact-execute.ts";
import { browserResult, safeTabName } from "./tool-results.ts";
import { OBSERVATION_CONTEXT_MAX_V1, OBSERVATION_SCOPE_PARAMS_V1 } from "./observation-scope.ts";
export function registerBrowserInspectV1(pi: ExtensionAPI, runtime: BrowserRuntimeV1) {
	pi.registerTool(defineTool({
		name: BROWSER_INSPECT_TOOL_V1,
		exposure: "model-only",
		label: "Browser Inspect",
		description: "Manage Chrome relay tabs. snapshot traverses virtualized content with completion evidence; snapshot_visible covers current DOM only.",
		promptSnippet: "Inspect Chrome pages; snapshot is the full-content path. Main agents need no approval.",
		promptGuidelines: [
			...BROWSER_SHARED_PROMPT_GUIDELINES,
			"open: named background tab, no focus; placement=agent-window uses one never-focused window per agent. HTTP(S) only; serve HTML via HTTP. discover then claim: tabId + new tabName; handoff returns claimed user tabs.",
			"transfer hands a tab to another agent of the same root session as tabName@yourAgentId; refs and coordinates start fresh.",
			"snapshot and read_full traverse virtualized scroll containers and restore position; use cursor pagination, not manual scrolling, reopening, or reclaiming. Full-text claims need scrolledContainers>0.",
			"Use snapshot_visible to refresh refs, browser_interact for actions, screenshot only for ref-less controls; screenshots are sensitive content.",
			"request_human raises a card in the page and waits for Continue/Cancel: use it for a captcha, a login or a confirmation only a person can give, then read the page again. It returns continue, cancel, timeout or unavailable; continue is not proof the page moved on.",
			"snapshot_visible text (case-insensitive name substring) AND role (exact) filter bounded AX/text in Relay before the AX cap. scanTruncated/matchesTruncated mark limits, not whole-page absence. Continue nextCursor without filters.",
			"scope=auto narrows to one main region: omittedRegions names what it skipped and contentComplete stays false. diff is against the previous full read (baseline=fresh means none); context widens each match.",
		],
		parameters: Type.Object({
			operation: StringEnum(BROWSER_INSPECT_OPERATIONS_V1),
			tabName: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Required for open and claim: a new owned tab name. Other operations may use the current owned tab." })),
			tabId: Type.Optional(Type.Integer({ minimum: 0, description: "Required for claim: the tabId returned by discover." })),
			placement: Type.Optional(StringEnum(BROWSER_OPEN_PLACEMENTS_V1)),
			toAgentId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Required for transfer: receiving agentId in the same root session." })),
			url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Required for open, or for navigate without history: an HTTP(S) URL." })),
			history: Type.Optional(StringEnum(BROWSER_NAVIGATE_HISTORY_V1, { description: "navigate target." })),
			level: Type.Optional(StringEnum(BROWSER_CONSOLE_LEVELS_V1, { description: "console level." })),
			pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "console substring." })),
			sinceCursor: Type.Optional(Type.String({ minLength: 2, maxLength: 32, description: "console/network nextCursor." })),
			requestId: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "network_body: requestId." })),
			extract: Type.Optional(StringEnum(["table", "forms", "links", "list"] as const, { description: "extract kind." })),
			selector: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "CSS selector." })),
			waitState: Type.Optional(StringEnum(["visible", "hidden", "text", "gone", "ready"] as const, { description: "wait_for state." })),
			failedOnly: Type.Optional(Type.Boolean({ description: "network only." })),
			resourceType: Type.Optional(StringEnum(BROWSER_NETWORK_RESOURCE_TYPES_V1, { description: "network only." })),
			status: Type.Optional(StringEnum(["loading", "complete"] as const)),
			timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
			all: Type.Optional(Type.Boolean()),
			cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
			limit: Type.Optional(Type.Integer({ minimum: 1 })),
			reason: Type.Optional(Type.String({ minLength: 1, maxLength: 280, description: "request_human: ask person." })),
			scope: Type.Optional(StringEnum(OBSERVATION_SCOPE_PARAMS_V1, { description: "auto or full." })),
			diff: Type.Optional(Type.Boolean({ description: "delta vs previous full read." })),
			context: Type.Optional(Type.Integer({ minimum: 1, maximum: OBSERVATION_CONTEXT_MAX_V1, description: "neighbours around match." })),
			text: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
			role: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		}, { additionalProperties: false }),
		// Reading one tab no longer blocks reading another: the relay serializes per tab
		// (`snapshot`/`screenshot`/`wait`...) and only structural operations take the
		// session lock. Writes stay sequential in browser_interact.
		executionMode: "parallel",
		execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return executeBrowserInspectV1(runtime, params, signal, ctx);
		},
	}));
}

export const BROWSER_EXECUTE_TOOL_V1 = "browser_execute" as const;
const WAIT_STATES_V1 = ["visible", "hidden", "text", "gone", "ready"] as const;
const EXTRACT_KINDS_V1 = ["table", "forms", "links", "list"] as const;

export function registerBrowserExecuteV1(pi: ExtensionAPI, runtime: BrowserRuntimeV1) {
	pi.registerTool(defineTool({
		name: BROWSER_EXECUTE_TOOL_V1,
		exposure: "model-only",
		label: "Browser Execute",
		description: "One pipeline: open/navigate, wait_for, batched actions, extract/snapshot, optional autoClose.",
		promptSnippet: "Run one browser pipeline in a single tool call; stops on first failure and never retries unknown writes.",
		promptGuidelines: [
			...BROWSER_SHARED_PROMPT_GUIDELINES,
			`browser_execute chains ${BROWSER_INSPECT_TOOL_V1} and ${BROWSER_INTERACT_TOOL_V1} in one call: 操作失败即停，batch 写入至多派发一次；dialog/导航安全门与单独调用一致。`,
		],
		parameters: Type.Object({
			tabName: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
			url: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
			open: Type.Optional(Type.Boolean()),
			navigate: Type.Optional(StringEnum(BROWSER_NAVIGATE_HISTORY_V1)),
			waitFor: Type.Optional(Type.Object({
				state: StringEnum(WAIT_STATES_V1),
				selector: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
				text: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
				timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
			}, { additionalProperties: false })),
			actions: Type.Optional(Type.Array(Type.Any(), { maxItems: 20 })),
			extract: Type.Optional(StringEnum(EXTRACT_KINDS_V1)),
			selector: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
			snapshot: Type.Optional(Type.Boolean()),
			autoClose: Type.Optional(Type.Boolean()),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const steps = [];
			const fail = (step, error) => ({ step, ok: false, error: error instanceof Error ? error.message : String(error) });
			let ok = true;
			let tabName = params.tabName === undefined ? undefined : safeTabName(params.tabName);
			const runInspect = async (step, input) => {
				const result = await executeBrowserInspectV1(runtime, input, signal, ctx);
				steps.push({ step, ok: true, result: result.details });
				return result;
			};
			try {
				if (params.url !== undefined || params.navigate !== undefined) {
					const shouldOpen = params.open === true || params.navigate === undefined;
					const input = shouldOpen
						? { operation: "open", tabName, url: params.url, ...(params.open === true ? { placement: "background-tab" } : {}) }
						: { operation: "navigate", tabName, ...(params.url === undefined ? { history: params.navigate } : { url: params.url }) };
					if (shouldOpen && tabName === undefined) throw new Error("browser_execute open 需要 tabName");
					await runInspect(shouldOpen ? "open" : "navigate", input);
				}
				if (params.waitFor !== undefined) {
					const waited = await runInspect("wait_for", { operation: "wait_for", tabName, waitState: params.waitFor.state, ...(params.waitFor.selector === undefined ? {} : { selector: params.waitFor.selector }), ...(params.waitFor.text === undefined ? {} : { text: params.waitFor.text }), ...(params.waitFor.timeoutMs === undefined ? {} : { timeoutMs: params.waitFor.timeoutMs }) });
					if (waited.details?.matched === false) {
						ok = false;
						steps[steps.length - 1] = { step: "wait_for", ok: false, timedOut: true, result: waited.details };
					}
				}
				if (ok && Array.isArray(params.actions) && params.actions.length > 0) {
					const result = await executeBrowserInteractionV1(pi, runtime, toolCallId, { operation: "execute", ...(tabName === undefined ? {} : { tabName }), actions: params.actions }, signal, ctx);
					steps.push({ step: "actions", ok: result.details?.ok !== false && result.details?.stopped !== true, result: result.details });
					if (result.details?.ok === false || result.details?.stopped === true) ok = false;
				}
				if (ok && params.extract !== undefined) {
					await runInspect("extract", { operation: "extract", tabName, extract: params.extract, ...(params.selector === undefined ? {} : { selector: params.selector }) });
				}
				if (ok && params.snapshot === true) await runInspect("snapshot_visible", { operation: "snapshot_visible", tabName });
			}
			catch (error) {
				ok = false;
				steps.push(fail("pipeline", error));
			}
			if (params.autoClose === true && ok && tabName !== undefined) {
				try {
					const closed = await executeBrowserInspectV1(runtime, { operation: "close", tabName }, signal, ctx);
					steps.push({ step: "close", ok: true, result: closed.details });
				}
				catch (error) {
					ok = false;
					steps.push(fail("close", error));
				}
			}
			return browserResult({ schemaVersion: 1, kind: "rotom-browser-execute", ok, tabName, steps });
		},
	}));
}
