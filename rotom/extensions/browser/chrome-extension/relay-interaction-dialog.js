// // Answering a JS dialog is not a page interaction: no ref, no hit-test and no readback of
// // a suspended tree. Chrome resolves the command after the dialog closes.
import { operationChrome } from "./operation-chrome.js";
import { dialogState } from "./relay-capture.js";
import { boundedInteractionReadback, observationValue } from "./relay-observation.js";
import { safeString } from "./relay-shared.js";
import { assertOwnedWithin } from "./relay-tabs.js";

export async function handleInteractionDialogV1(name, item, payload, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

		// Handling a dialog is not a page interaction: no ref, no hit-test, no readback
		// of a suspended tree. Chrome resolves the command after the dialog closes.
		if (typeof payload.accept !== "boolean") throw new Error("interaction dialog requires accept");
		const accept = payload.accept;
		// An empty prompt answer is legitimate, so this cannot use safeString (which
		// rejects the empty string).
		const promptText = payload.promptText === undefined ? undefined : (typeof payload.promptText === "string" && payload.promptText.length <= 500 && !payload.promptText.includes("\0") ? payload.promptText : undefined);
		if (payload.promptText !== undefined && promptText === undefined) throw new Error("interaction dialog promptText invalid");
		if (!accept && promptText !== undefined) throw new Error("interaction dialog promptText requires accept=true");
		for (const field of ["targetRef", "dropRef", "paths", "key", "modifiers", "text", "replace", "option", "direction", "amount", "expect", "x", "y", "observationEpoch", "force"]) {
			if (payload[field] !== undefined) throw new Error("interaction dialog parameters invalid");
		}
		const current = dialogState.get(item.tabId);
		if (current === undefined) throw new Error("interaction dialog is not open on this tab");
		await assertOwned(item);
		assertOperation();
		await chrome.debugger.sendCommand({ tabId: item.tabId }, "Page.handleJavaScriptDialog", { accept, ...(promptText === undefined ? {} : { promptText }) });
		assertOperation();
		// Chrome closed it when the command resolved; the record is cleared here so a
		// missing `javascriptDialogClosed` event cannot leave the tab blocked forever.
		const handled = dialogState.closed(item.tabId) ?? current;
		await assertOwned(item);
		let readback;
		try { readback = await boundedInteractionReadback(name, item, assertOperation); }
		catch {
			const tab = await chrome.tabs.get(item.tabId);
			assertOperation();
			readback = observationValue(name, item, tab, [], true);
		}
		assertOperation();
		return {
			schemaVersion: 1,
			kind: "rotom-browser-interaction-result",
			actionId: safeString(payload.actionId, "actionId", 128),
			action: "dialog",
			acknowledged: true,
			effect: {
				dispatch: "handleJavaScriptDialog",
				accept,
				dialog: handled,
				...(handled.sensitive ? { sensitive: true } : {}),
				...(promptText === undefined ? {} : { promptTextLength: [...promptText].length }),
			},
			readback,
		};
	}
