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
import { handleExtractOperationV1, handleWaitForOperationV1 } from "./relay-full-read.js";
import { record } from "./relay-shared.js";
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
