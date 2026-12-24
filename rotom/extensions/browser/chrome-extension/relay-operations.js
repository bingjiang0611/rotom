// // The `operation` dispatcher: dialog gate, payload guard and one call per operation.
// // Each operation lives in its own module; this file only routes.
import { DIALOG_CURRENT_TAB_OPERATIONS_V1 } from "./dialog-state.js";
import { operationChrome } from "./operation-chrome.js";
import { dialogState } from "./relay-capture.js";
import { attach } from "./relay-attach.js";
import { requestHumanInterventionV1 } from "./relay-human.js";
import { performInteraction } from "./relay-interaction.js";
import { handleDevtoolsOperationV1 } from "./relay-op-devtools.js";
import { handleConsoleOperationV1, handleDownloadsOperationV1, handleNetworkOperationV1, handleReadFullOperationV1, handleScreenshotOperationV1, handleSnapshotOperationV1 } from "./relay-op-observe.js";
import { handleClaimOperationV1, handleCloseOperationV1, handleDiscoverOperationV1, handleHandoffOperationV1, handleHelloOperationV1, handleNavigateOperationV1, handleOpenOperationV1, handleRecoverOperationV1, handleSwitchOperationV1, handleTabsOperationV1, handleTransferOperationV1, handleWaitOperationV1 } from "./relay-op-session.js";
import { evaluateIsolatedV1, isIsolatedWorldDestroyedV1, sanitizeExtractDataV1 } from "./full-read.js";
import { structuredExtract, waitPredicate } from "./relay-full-read.js";
import { record, safeString } from "./relay-shared.js";
import { owned } from "./relay-state.js";
import { assertOwnedWithin } from "./relay-tabs.js";

function dialogGateV1(state, operation, payload) {
	if (operation === "interact" && payload?.action === "dialog") return undefined;
	let tabId;
	let name;
	try {
		name = typeof payload?.tabName === "string" ? payload.tabName
			: DIALOG_CURRENT_TAB_OPERATIONS_V1.includes(operation) ? state.currentTabName : undefined;
		if (typeof name !== "string") return undefined;
		tabId = owned(state, name).item.tabId;
	} catch { return undefined; }
	const blocked = dialogState.blocking(operation, tabId);
	return blocked === undefined ? undefined : { ...blocked, tabName: name };
}

export async function handleOperation(state, operation, payload, expectedEpoch, assertOperation = () => undefined) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);
	// Challenge waits share the operation's own deadline, so the start is recorded here.
	const startedAt = Date.now();
	assertOperation();
	if (!record(payload)) throw new Error("payload invalid");
	const dialogBlocked = dialogGateV1(state, operation, payload);
	if (dialogBlocked !== undefined) return dialogBlocked;
	if (operation === "hello") return handleHelloOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "open") return handleOpenOperationV1(state, payload, assertOperation, expectedEpoch, startedAt);
	if (operation === "discover") return handleDiscoverOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "claim") return handleClaimOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "transfer") return handleTransferOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "tabs") return handleTabsOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "switch") return handleSwitchOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "snapshot") return handleSnapshotOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "read_full") return handleReadFullOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "console") return handleConsoleOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "network") return handleNetworkOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "wait") return handleWaitOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "extract") return handleExtractOperationV1(state, payload, assertOperation);
	if (operation === "wait_for") return handleWaitForOperationV1(state, payload, assertOperation);
	if (operation === "navigate") return handleNavigateOperationV1(state, payload, assertOperation, expectedEpoch, startedAt);
	if (operation === "screenshot") return handleScreenshotOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "downloads") return handleDownloadsOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "devtools") return handleDevtoolsOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "request_human") {
		const { item } = owned(state, payload.tabName);
		await attach(item, assertOperation);
		await assertOwned(item);
		return requestHumanInterventionV1({ item, payload, assertOperation });
	}
	if (operation === "interact") { const { name, item } = owned(state, payload.tabName); return performInteraction(name, item, payload, assertOperation); }
	if (operation === "close") return handleCloseOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "handoff") return handleHandoffOperationV1(state, payload, assertOperation, expectedEpoch);
	if (operation === "recover") return handleRecoverOperationV1(state, payload, assertOperation, expectedEpoch);
	throw new Error("operation denied");
}

const EXTRACT_KINDS_V1 = ["table", "forms", "links", "list"];
const WAIT_STATES_V1 = ["visible", "hidden", "text", "gone", "ready"];
const MAX_WAIT_FOR_MS_V1 = 30_000;

export async function handleExtractOperationV1(state, payload, assertOperation) {
	const { name, item } = owned(state, payload.tabName);
	if (!EXTRACT_KINDS_V1.includes(payload.extract)) throw new Error("extract kind invalid");
	const selector = payload.selector === undefined ? undefined : safeString(payload.selector, "selector", 256);
	if (payload.selector !== undefined && selector === undefined) throw new Error("extract selector invalid");
	await attach(item, assertOperation);
	const debuggee = { tabId: item.tabId };
	const chrome = globalThis.chrome;
	const evaluated = await evaluateIsolatedV1(chrome, debuggee, `(${structuredExtract.toString()})(${JSON.stringify(payload.extract)}, ${JSON.stringify(selector ?? null)})`, 6_000, assertOperation, {}, "rotom-extract");
	assertOperation();
	if (!evaluated.ok) throw new Error("extract timed out");
	if (evaluated.value?.exceptionDetails) throw new Error("extract failed on page");
	const value = evaluated.value?.result?.value;
	if (value === undefined || value === null) throw new Error("extract returned no data");
	const sanitized = sanitizeExtractDataV1(payload.extract, value);
	return { schemaVersion: 1, kind: "rotom-browser-extract", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, extract: payload.extract, data: sanitized.data, ...(sanitized.truncated ? { truncated: true } : {}) };
}

export async function handleWaitForOperationV1(state, payload, assertOperation) {
	const { name, item } = owned(state, payload.tabName);
	const waitState = payload.waitState === undefined ? "visible" : payload.waitState;
	if (!WAIT_STATES_V1.includes(waitState)) throw new Error("wait_for state invalid");
	const selector = payload.selector === undefined ? undefined : safeString(payload.selector, "selector", 256);
	if (payload.selector !== undefined && selector === undefined) throw new Error("wait_for selector invalid");
	const text = payload.text === undefined ? undefined : safeString(payload.text, "text", 512);
	if (payload.text !== undefined && text === undefined) throw new Error("wait_for text invalid");
	if ((waitState === "visible" || waitState === "hidden") && selector === undefined) throw new Error("wait_for visible/hidden requires selector");
	if ((waitState === "text" || waitState === "gone") && text === undefined) throw new Error("wait_for text/gone requires text");
	const timeoutMs = payload.timeoutMs === undefined ? 5_000 : Number(payload.timeoutMs);
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_FOR_MS_V1) throw new Error("wait_for timeoutMs invalid");
	await attach(item, assertOperation);
	const debuggee = { tabId: item.tabId };
	const chrome = globalThis.chrome;
	const worldState = {};
	const startedAt = Date.now();
	while (true) {
		assertOperation();
		const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
		const evaluated = await evaluateIsolatedV1(chrome, debuggee, `(${waitPredicate.toString()})(${JSON.stringify({ state: waitState, selector: selector ?? null, text: text ?? null })})`, Math.min(remaining, 1_000), assertOperation, worldState, "rotom-wait-for");
		assertOperation();
		if (evaluated.ok && !evaluated.value?.exceptionDetails && evaluated.value?.result?.value === true) {
			return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, state: waitState, matched: true, timedOut: false, elapsedMs: Date.now() - startedAt };
		}
		if (evaluated.ok && evaluated.value?.exceptionDetails) {
			// A navigation destroyed the world: drop the stale context and keep polling once.
			// Any other page exception (for example an invalid selector) fails the wait once.
			if (!isIsolatedWorldDestroyedV1(evaluated)) throw new Error("wait_for failed on page");
			worldState.contextId = undefined;
		}
		if (Date.now() - startedAt >= timeoutMs) {
			return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, state: waitState, matched: false, timedOut: true, elapsedMs: Date.now() - startedAt };
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
