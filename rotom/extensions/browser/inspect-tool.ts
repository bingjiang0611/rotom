import { BROWSER_INSPECT_TOOL_V1, BROWSER_INTERACT_TOOL_V1, BROWSER_INSPECT_OPERATIONS_V1, BROWSER_OPEN_PLACEMENTS_V1, BROWSER_NAVIGATE_HISTORY_V1, BROWSER_CONSOLE_LEVELS_V1, BROWSER_NETWORK_RESOURCE_TYPES_V1 } from "./browser-relay.ts";
import { BROWSER_SHARED_PROMPT_GUIDELINES } from "./tool-contract.ts";
import { Type, StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BrowserRuntimeV1 } from "./browser-runtime.ts";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { executeBrowserInspectV1 } from "./inspect-execute.ts";
import { browserResult, safeTabName, RESULT_FENCE_OVERHEAD_BYTES } from "./tool-results.ts";
import { MAX_RESULT_BYTES } from "./tool-contract.ts";
import { OBSERVATION_CONTEXT_MAX_V1, OBSERVATION_SCOPE_PARAMS_V1 } from "./observation-scope.ts";

import { BATCH_ACTIONS_SCHEMA_V1, executeInteractionBatchV1 } from "./interact-tool.ts";
import { parseBatchActionsV1, challengeBlocksV1 } from "./batch-actions.ts";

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
			text: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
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

/** Why a pipeline must stop immediately after this inspect step. */
function inspectStopReasonV1(details: unknown): string | undefined {
	if (details === null || typeof details !== "object") return undefined;
	const record = details as Record<string, unknown>;
	if (record.kind === "needs-approval") return "needs-approval";
	if (record.kind === "dialog-blocking") return "dialog-blocking";
	if (challengeBlocksV1(record.challenge)) return "challenge";
	return undefined;
}

/** Metadata-only view of an open/navigate observation; nodes stay out of intermediate steps. */
function summarizeNavigationResultV1(details: unknown): unknown {
	if (details === null || typeof details !== "object") return details;
	const value = details as Record<string, unknown>;
	return {
		schemaVersion: value.schemaVersion,
		kind: value.kind,
		...(typeof value.tabName === "string" ? { tabName: value.tabName } : {}),
		...(typeof value.tabId === "number" ? { tabId: value.tabId } : {}),
		...(typeof value.documentGeneration === "number" ? { documentGeneration: value.documentGeneration } : {}),
		...(typeof value.url === "string" ? { url: value.url } : {}),
		...(typeof value.status === "string" ? { status: value.status } : {}),
		...(value.challenge === undefined ? {} : { challenge: value.challenge }),
		...(value.aftermath === undefined ? {} : { aftermath: value.aftermath }),
		...(typeof value.reclaimedTabName === "string" ? { reclaimedTabName: value.reclaimedTabName } : {}),
		...(Array.isArray(value.reclaimedTabNames) ? { reclaimedTabNames: value.reclaimedTabNames } : {}),
		observationOmitted: true,
	};
}

function byteLengthV1(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
}

function truncateUtf8V1(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let result = "";
	let bytes = 0;
	for (const character of text) {
		const size = Buffer.byteLength(character, "utf8");
		if (bytes + size > maxBytes) break;
		result += character;
		bytes += size;
	}
	return result;
}

/**
 * Bound a step result so a single oversized observation cannot push the whole pipeline
 * result past the 128 KiB browser limit after the page was already mutated.
 */
function shrinkJsonValueV1(root: unknown, maxBytes: number): unknown {
	if (byteLengthV1(root) <= maxBytes) return root;
	let current: unknown;
	try { current = JSON.parse(JSON.stringify(root)); }
	catch { return { schemaVersion: 1, kind: "truncated", truncated: true }; }
	if (current !== null && typeof current === "object" && !Array.isArray(current))
		(current as Record<string, unknown>).truncated = true;
	if (current !== null && typeof current === "object" && !Array.isArray(current) && (current as Record<string, unknown>).contentComplete === true)
		(current as Record<string, unknown>).contentComplete = false;
	for (let guard = 0; guard < 200 && byteLengthV1(current) > maxBytes; guard += 1) {
		const candidates: Array<{ bytes: number; apply: () => void }> = [];
		const visit = (value: unknown, parent: Record<string | number, unknown>, key: string | number) => {
			if (typeof value === "string") {
				const bytes = Buffer.byteLength(value, "utf8");
				if (bytes > 32) candidates.push({ bytes, apply: () => { parent[key] = truncateUtf8V1(value, Math.floor(bytes * 3 / 4)); } });
				return;
			}
			if (Array.isArray(value)) {
				if (value.length > 1) candidates.push({ bytes: byteLengthV1(value), apply: () => { parent[key] = value.slice(0, Math.floor(value.length / 2)); } });
				for (let index = 0; index < value.length; index += 1) visit(value[index], value as unknown as Record<string | number, unknown>, index);
				return;
			}
			if (value !== null && typeof value === "object") {
				const object = value as Record<string, unknown>;
				for (const name of Object.keys(object)) visit(object[name], object, name);
			}
		};
		if (current !== null && typeof current === "object") visit(current, { root: current }, "root");
		if (candidates.length === 0) break;
		candidates.sort((left, right) => right.bytes - left.bytes);
		candidates[0].apply();
	}
	if (byteLengthV1(current) > maxBytes) {
		const source = current !== null && typeof current === "object" && !Array.isArray(current) ? current as Record<string, unknown> : {};
		current = { schemaVersion: source.schemaVersion ?? 1, ...(typeof source.kind === "string" ? { kind: source.kind } : {}), truncated: true };
	}
	return current;
}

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
			actions: BATCH_ACTIONS_SCHEMA_V1,
			extract: Type.Optional(StringEnum(EXTRACT_KINDS_V1)),
			selector: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
			snapshot: Type.Optional(Type.Boolean()),
			autoClose: Type.Optional(Type.Boolean()),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const steps: Array<Record<string, unknown>> = [];
			const fail = (step: string, error: unknown) => ({ step, ok: false, error: error instanceof Error ? error.message : String(error) });
			let ok = true;
			let openedByPipeline = false;
			let payloadTruncated = false;
			let batchSeed: { tabId?: number; documentGeneration?: number } | undefined;
			let tabName = params.tabName === undefined ? undefined : safeTabName(params.tabName);
			const hasFollowingSteps = params.waitFor !== undefined || (Array.isArray(params.actions) && params.actions.length > 0) || params.extract !== undefined || params.snapshot === true || params.autoClose === true;
			const runInspect = async (step: string, input: Record<string, unknown>, summarize = false) => {
				const result = await executeBrowserInspectV1(runtime, input, signal, ctx);
				const details = result.details;
				const stopReason = inspectStopReasonV1(details);
				if (stopReason !== undefined) {
					ok = false;
					steps.push({ step, ok: false, stopped: stopReason, result: summarize ? summarizeNavigationResultV1(details) : details });
				} else {
					steps.push({ step, ok: true, result: summarize ? summarizeNavigationResultV1(details) : details });
				}
				return { result, stopReason };
			};
			try {
				const hasUrl = params.url !== undefined;
				const hasHistory = params.navigate !== undefined;
				if (params.open === true && hasHistory) throw new Error("browser_execute open 与 navigate 互斥");
				if (hasUrl && hasHistory) throw new Error("browser_execute url 与 navigate 互斥");
				if (params.open === true && !hasUrl) throw new Error("browser_execute open 需要 url");
				if (params.open === false && !hasUrl && !hasHistory) throw new Error("browser_execute open=false 需要 url 或 navigate");
				if (hasUrl || hasHistory) {
					const shouldOpen = hasUrl && !hasHistory && params.open !== false;
					if (shouldOpen && tabName === undefined) throw new Error("browser_execute open 需要 tabName");
					const input = shouldOpen
						? { operation: "open", tabName, url: params.url, ...(params.open === true ? { placement: "background-tab" } : {}) }
						: { operation: "navigate", tabName, ...(hasUrl ? { url: params.url } : { history: params.navigate }) };
					const navigated = await runInspect(shouldOpen ? "open" : "navigate", input, hasFollowingSteps);
					const navigationDetails = navigated.result.details as Record<string, unknown> | undefined;
					if (typeof navigationDetails?.tabId === "number" || typeof navigationDetails?.documentGeneration === "number")
						batchSeed = { ...(typeof navigationDetails.tabId === "number" ? { tabId: navigationDetails.tabId } : {}), ...(typeof navigationDetails.documentGeneration === "number" ? { documentGeneration: navigationDetails.documentGeneration } : {}) };
					if (shouldOpen && navigated.stopReason === undefined) openedByPipeline = true;
				}
				if (ok && params.waitFor !== undefined) {
					const waited = await runInspect("wait_for", { operation: "wait_for", tabName, waitState: params.waitFor.state, ...(params.waitFor.selector === undefined ? {} : { selector: params.waitFor.selector }), ...(params.waitFor.text === undefined ? {} : { text: params.waitFor.text }), ...(params.waitFor.timeoutMs === undefined ? {} : { timeoutMs: params.waitFor.timeoutMs }) });
					if (waited.result.details?.matched === false) {
						ok = false;
						steps[steps.length - 1] = { step: "wait_for", ok: false, timedOut: true, result: waited.result.details };
					}
				}
				if (ok && Array.isArray(params.actions) && params.actions.length > 0) {
					const batch = parseBatchActionsV1({ operation: "execute", ...(tabName === undefined ? {} : { tabName }), actions: params.actions });
					const result = await executeInteractionBatchV1(pi, runtime, `${toolCallId}:actions`, { tabName: batch?.tabName, steps: batch?.steps ?? [], ...(batchSeed === undefined ? {} : { previous: batchSeed }), signal, ctx });
					const details = result.details as Record<string, unknown>;
					const completed = details?.completed === true && details?.stopReason === undefined;
					steps.push({ step: "actions", ok: completed, result: details });
					if (!completed) ok = false;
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
			if (params.autoClose === true && ok && openedByPipeline && tabName !== undefined) {
				try {
					const closed = await executeBrowserInspectV1(runtime, { operation: "close", tabName }, signal, ctx);
					steps.push({ step: "close", ok: true, result: closed.details });
				}
				catch (error) {
					ok = false;
					steps.push(fail("close", error));
				}
			}
			const targetBytes = MAX_RESULT_BYTES - RESULT_FENCE_OVERHEAD_BYTES;
			const payload: Record<string, unknown> = { schemaVersion: 1, kind: "rotom-browser-execute", ok, tabName, steps };
			for (let guard = 0; guard < 200 && byteLengthV1(payload) > targetBytes - 128; guard += 1) {
				let largest: { index: number; bytes: number } | undefined;
				for (const [index, step] of steps.entries()) {
					if (step.result === undefined) continue;
					const bytes = byteLengthV1(step.result);
					if (largest === undefined || bytes > largest.bytes) largest = { index, bytes };
				}
				if (largest === undefined) break;
				if (largest.bytes <= 256) break;
				const step = steps[largest.index];
				step.result = shrinkJsonValueV1(step.result, Math.max(256, Math.floor(largest.bytes * 3 / 4) - 64));
				payloadTruncated = true;
			}
			if (byteLengthV1(payload) > targetBytes - 128) {
				for (const step of steps) if (step.result !== undefined) step.result = shrinkJsonValueV1(step.result, 256);
				payloadTruncated = true;
			}
			if (payloadTruncated) payload.truncated = true;
			return browserResult(payload);
		},
	}));
}
