// // `interact` coordinator: origin re-check, sensitive-target gate, target resolution, the
// // dialog race, settle/change readback and the final result shape. The per-action dispatch
// // lives in relay-interaction-mouse.js / relay-interaction-input.js.
import { raceDispatchAgainstDialog } from "./dispatch-race.js";
import { foreignExtensionInterventionV1 } from "./extension-overlay.js";
import { hitTestRefusalForTargetStateV1, hitTestRequiredV1 } from "./hit-test.js";
import { evaluateInteractionExpectation, interactionTargetChange, parseInteractionExpectation } from "./interaction-target-state.js";
import { operationChrome } from "./operation-chrome.js";
import { relayOperationDeadlineMs, valueWithinRelayDeadline } from "./relay-deadline.js";
import { relayUrl as safeUrl } from "./tab-list-status.js";
import { aftermathForActionV1 } from "./relay-aftermath.js";
import { attach, childSessionEntries, selfHealForeignOverlayV1 } from "./relay-attach.js";
import { dialogState } from "./relay-capture.js";
import { challengeProbeOnlyV1 } from "./relay-challenge.js";
import { interactionSensitivity, interactionTargetObjectId, interactionTargetState } from "./relay-dispatch.js";
import { handleInteractionDialogV1 } from "./relay-interaction-dialog.js";
import { dispatchKeypressActionV1, dispatchScrollActionV1, dispatchSelectActionV1, dispatchTypeActionV1, dispatchUploadActionV1 } from "./relay-interaction-input.js";
import { dispatchClickActionV1, dispatchDragActionV1, dispatchPointerActionV1 } from "./relay-interaction-mouse.js";
import { interactionTarget } from "./relay-interaction-target.js";
import { INTERACTION_SETTLE_MS, INTERACTION_SETTLE_POLL_MS } from "./relay-limits.js";
import { axStates, axValue, boundedInteractionReadback, observationValue } from "./relay-observation.js";
import { INTERACTIVE_OBSERVATION_ROLES_V1, MAX_INTERACTION_DIFF_NODES_V1, diffInteractiveNodesV1, interactiveObservationNodesV1 } from "./interaction-observation.js";
import { formatScopedAxRef } from "./scoped-ax-ref.js";
import { safeString } from "./relay-shared.js";
import { itemOriginV1, sessionOwningTabId, spawnedTabOpeners, touchItem } from "./relay-state.js";
import { assertOwnedWithin } from "./relay-tabs.js";

const INTERACTION_DIFF_ACTIONS_V1 = new Set(["click", "dblclick", "right_click", "type", "select", "keypress"]);

export async function interactiveAxNodes(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const scopes = [{ scopeId: "r", params: { tabId: item.tabId } }];
	for (const entry of childSessionEntries(item.tabId)) {
		const ready = await valueWithinRelayDeadline(entry.ready, 1_000);
		if (ready.ok) scopes.push({ scopeId: entry.scopeId, params: { tabId: item.tabId, sessionId: entry.sessionId } });
	}
	const nodes = [];
	const seen = new Set();
	let readable = false;
	for (const scope of scopes) {
		const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(scope.params, "Accessibility.getFullAXTree"), 1_500).catch(() => undefined);
		assertOperation();
		const tree = evaluated?.ok ? evaluated.value?.nodes : undefined;
		if (!Array.isArray(tree)) continue;
		readable = true;
		for (const node of tree) {
			if (node?.ignored === true || !Number.isInteger(node?.backendDOMNodeId)) continue;
			const role = axValue(node, "role");
			if (!INTERACTIVE_OBSERVATION_ROLES_V1.has(role)) continue;
			const ref = formatScopedAxRef(item.documentGeneration, scope.scopeId, node.backendDOMNodeId);
			if (seen.has(ref)) continue;
			seen.add(ref);
			nodes.push({ ref, role, name: axValue(node, "name"), states: axStates(node) });
			if (nodes.length >= MAX_INTERACTION_DIFF_NODES_V1) return nodes;
		}
	}
	return readable ? nodes : interactiveObservationNodesV1(item.lastObservationNodes ?? []);
}

export async function performInteraction(name, item, payload, assertOperation = () => undefined) {

	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);
	touchItem(item);
	assertOperation();
	await attach(item, assertOperation);
	await assertOwned(item);
	assertOperation();
	if (payload.action === "dialog") return handleInteractionDialogV1(name, item, payload, assertOperation);

	// Re-check the tab's origin immediately before dispatching a write. The caller's
	// authorized set is what the policy layer granted; if a server-side redirect moved the
	// tab somewhere else, that origin was never authorized and the write must not happen.
	if (payload.action !== "scroll" && payload.allowedOrigins !== undefined) {
		if (!Array.isArray(payload.allowedOrigins) || payload.allowedOrigins.some((origin) => typeof origin !== "string")) throw new Error("interaction allowedOrigins invalid");
		const tab = await chrome.tabs.get(item.tabId);
		assertOperation();
		const currentUrl = safeUrl(tab.url);
		const currentOrigin = itemOriginV1(currentUrl);
		if (currentOrigin === undefined || !payload.allowedOrigins.includes(currentOrigin)) {
			return { schemaVersion: 1, kind: "needs-approval", tabName: name, origin: currentOrigin ?? "", capability: "interact", reason: "origin" };
		}
	}
	if (payload.allowDownload !== undefined) {
		const owner = sessionOwningTabId(item.tabId);
		if (owner) owner.allowDownload = payload.allowDownload === true;
	}
	const target = await interactionTarget(name, item, payload, assertOperation);
	assertOperation();
	// Baseline and after use the exact same AX scope and cap so OOPIF/over-cap nodes are not
	// reported as removed. Read-only actions such as scroll pay no AX round trip for a diff.
	const wantsDiff = INTERACTION_DIFF_ACTIONS_V1.has(target.action);
	const interactiveBaseline = wantsDiff ? await interactiveAxNodes(item, assertOperation) : undefined;
	if (payload.force !== undefined && typeof payload.force !== "boolean") throw new Error("interaction force invalid");
	const force = payload.force === true;
	// A sensitive target is refused before anything is dispatched: Pi asks the user and
	// re-sends the same action with `confirmed: true`. The label never leaves the worker.
	const sensitive = payload.action === "scroll" ? undefined : await interactionSensitivity(target, assertOperation);
	if (sensitive !== undefined && payload.confirmed !== true) {
		return { schemaVersion: 1, kind: "needs-confirmation", tabName: name, origin: itemOriginV1(safeUrl(item.url)) ?? "", capability: "interact", ...sensitive };
	}
	const expectation = parseInteractionExpectation(payload.expect);
	if (expectation && (target.action === "scroll" || target.coordinate === true)) throw new Error("interaction expect requires a targetRef click, type, select, or keypress");
	const stateObjectId = target.action === "scroll" ? undefined : await interactionTargetObjectId(target, assertOperation);
	const stateBefore = await interactionTargetState(target.debuggee, stateObjectId, assertOperation);
	assertOperation();
	// Visible, enabled and not covered are checked here, before any write. A covered point
	// is a clean refusal because nothing was dispatched; `force: true` is the escape hatch.
	if (!force && hitTestRequiredV1(target.action, false)) {
		const disabled = hitTestRefusalForTargetStateV1(stateBefore);
		if (disabled !== undefined) throw new Error(disabled);
	}
	// A new document invalidates the generation; a challenge probe only runs if it changed.
	const urlBefore = item.url;
	const generationBefore = item.documentGeneration;
	let healedForeignOverlay = false;
	let effect;
	// A dialog suspends the renderer, so the input command that triggers one never
	// resolves: the release waits for the page to resume. Race the whole dispatch against
	// dialog detection so the caller learns about the dialog instead of timing out.
	const dispatchAction = async () => {
		const ctx = { target, item, payload, stateObjectId, chrome, assertOwned, assertOperation, force };
		const produced = target.action === "click" ? await dispatchClickActionV1(ctx)
			: target.action === "hover" || target.action === "dblclick" || target.action === "right_click" ? await dispatchPointerActionV1(ctx)
			: target.action === "drag" ? await dispatchDragActionV1(ctx)
			: target.action === "upload" ? await dispatchUploadActionV1(ctx)
			: target.action === "keypress" ? await dispatchKeypressActionV1(ctx)
			: target.action === "type" ? await dispatchTypeActionV1(ctx)
			: target.action === "select" ? await dispatchSelectActionV1(ctx)
			: await dispatchScrollActionV1(ctx);
		if (produced !== undefined) effect = produced;
	};
	// A dialog suspends the page, so the dispatch cannot finish while one is open: watch for
	// it during the dispatch. "No dialog yet" is not a completion — answering settled there
	// would return before the action finished, release the tab lock under it, and drop the
	// action's own effect fields. A dispatch that outlives the operation deadline is
	// reported as a timeout, which the client turns into unknown, never into success.
	const raced = await raceDispatchAgainstDialog({
		dispatch: async () => {
			try { return await dispatchAction(); }
			catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// A foreign extension (a password manager's injected frame) can take the debugger
				// session down mid-command. Heal at most once per interaction: remove only its
				// overlays and re-attach the same tab. The write is never replayed, so what
				// reached the page stays unknown.
				if (healedForeignOverlay || !foreignExtensionInterventionV1(message)) throw error;
				healedForeignOverlay = true;
				const cleaned = await selfHealForeignOverlayV1(item, assertOperation);
				throw new Error(`${message}; removed ${cleaned?.removed ?? 0} third-party extension overlay(s) and re-attached the tab once. The write was not replayed: this action's outcome is unknown, re-check the page read-only before deciding anything.`);
			}
		},
		dialog: () => dialogState.get(item.tabId),
		deadlineMs: relayOperationDeadlineMs("interact", payload),
		pollMs: INTERACTION_SETTLE_POLL_MS,
	});
	if (raced.timedOut !== undefined) throw new Error("browser interaction dispatch timeout: 动作仍在执行，结果 unknown");
	if (raced.dialog !== undefined) {
		await assertOwned(item);
		const tab = await chrome.tabs.get(item.tabId);
		assertOperation();
		return {
			schemaVersion: 1,
			kind: "rotom-browser-interaction-result",
			actionId: safeString(payload.actionId, "actionId", 128),
			action: target.action,
			acknowledged: true,
			effect: { ...(effect ?? {}), dispatchSettled: false, dialogOpened: true, dialog: { type: raced.dialog.type, message: raced.dialog.message, ...(raced.dialog.sensitive ? { sensitive: true } : {}) } },
			// The tree is unreadable while suspended: explicitly empty, not stale.
			readback: observationValue(name, item, tab, [], true),
		};
	}
	if (target.action !== "scroll") {
		let stateAfter;
		if (expectation !== undefined) {
			// An expectation is a claim about the final state, so it keeps the whole
			// window: a field that reverts itself only reads as unmet at the end.
			await new Promise((resolve) => setTimeout(resolve, INTERACTION_SETTLE_MS));
			assertOperation();
			stateAfter = await interactionTargetState(target.debuggee, stateObjectId, assertOperation);
		} else {
			const settleStartedAt = Date.now();
			stateAfter = await interactionTargetState(target.debuggee, stateObjectId, assertOperation);
			// An unobservable target never changes, so waiting the rest of the window only
			// delays the answer.
			while (stateAfter !== undefined && !interactionTargetChange(stateBefore, stateAfter).changed && Date.now() - settleStartedAt < INTERACTION_SETTLE_MS) {
				await new Promise((resolve) => setTimeout(resolve, INTERACTION_SETTLE_POLL_MS));
				assertOperation();
				stateAfter = await interactionTargetState(target.debuggee, stateObjectId, assertOperation);
			}
		}
		assertOperation();
		const change = interactionTargetChange(stateBefore, stateAfter);
		const expectationResult = evaluateInteractionExpectation(expectation, stateAfter);
		effect = {
			...(effect ?? {}),
			target: { observed: stateAfter !== undefined, changed: change.changed, ...(change.transitions.length ? { transitions: change.transitions } : {}) },
			...(expectationResult ? { expectation: expectationResult } : {}),
		};
	}
	assertOperation();
	let readback;
	try { readback = await boundedInteractionReadback(name, item, assertOperation); }
	catch {
		const tab = await chrome.tabs.get(item.tabId);
		assertOperation();
		readback = observationValue(name, item, tab, [], true);
	}
	assertOperation();
	// Only a document change can be a challenge; probing every click would cost a page read
	// for an answer that cannot have changed.
	const challenge = item.documentGeneration !== generationBefore ? await challengeProbeOnlyV1(item, assertOperation) : undefined;
	assertOperation();
	// A challenge rides inside the effect: that is the part of an interaction result the
	// client validates leaf by leaf, so it cannot be silently dropped on the way to the model.
	const reanchored = target.reanchored === true;
	const finalEffect = effect === undefined && challenge === undefined && !reanchored
		? undefined
		: { ...(effect ?? {}), ...(reanchored ? { reanchored: true } : {}), ...(challenge === undefined ? {} : { challenge }) };
	const state = sessionOwningTabId(item.tabId);
	const aftermath = state === undefined ? undefined : await aftermathForActionV1({
		state,
		item,
		from: urlBefore,
		generationChanged: item.documentGeneration !== generationBefore,
		spawnedTabIds: [...spawnedTabOpeners].filter(([, opener]) => opener === item.tabId).map(([tabId]) => tabId),
		allowedOrigins: payload.allowedOrigins,
		challenge,
		assertOperation,
	});
	let diff;
	if (wantsDiff) try {
		const interactiveAfter = await interactiveAxNodes(item, assertOperation);
		diff = {
			...diffInteractiveNodesV1(interactiveBaseline, interactiveAfter),
			documentStatus: {
				navigated: item.documentGeneration !== generationBefore || urlBefore !== item.url,
				...(typeof item.url === "string" ? { url: item.url } : {}),
				...(aftermath !== undefined && typeof aftermath.httpStatus === "number" ? { httpStatus: aftermath.httpStatus } : {}),
				...(aftermath !== undefined && typeof aftermath.redirects === "number" ? { redirects: aftermath.redirects } : {}),
			},
		};
	} catch { /* diff is an enhancement; never turn a completed write into a failure */ }
	return {
		schemaVersion: 1,
		kind: "rotom-browser-interaction-result",
		actionId: safeString(payload.actionId, "actionId", 128),
		action: target.action,
		acknowledged: true,
		...(finalEffect === undefined ? {} : { effect: finalEffect }),
		...(aftermath === undefined ? {} : { aftermath }),
		...(diff === undefined ? {} : { diff }),
		...(reanchored ? { reanchored: true } : {}),
		readback,
	};
}
