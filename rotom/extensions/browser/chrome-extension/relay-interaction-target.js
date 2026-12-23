// // Resolve an interaction target from a ref or coordinate and pull its live state.
import { validateCoordinateBinding } from "./coordinate-click.js";
import { interactionScrollTarget } from "./interaction-scroll-target.js";
import { isBrowserKeyV1, normalizeModifiersV1 } from "./key-table.js";
import { operationChrome } from "./operation-chrome.js";
import { BROWSER_POINTER_ACTIONS_V1 } from "./pointer-events.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { axStates } from "./relay-observation.js";
import { formatScopedAxRef, parseScopedAxRef } from "./scoped-ax-ref.js";
import { childSessionEntries } from "./relay-attach.js";
import { coordinateHitTarget, layoutMetricsWithin } from "./relay-dispatch.js";
import { SCROLL_TARGET_WAIT_MS } from "./relay-limits.js";
import { observedInteractionNode } from "./interaction-observation.js";
import { safeString } from "./relay-shared.js";
import { assertOwnedWithin } from "./relay-tabs.js";

export function interactionRef(value, generation) {
	const ref = safeString(value, "targetRef", 128);
	const parsed = parseScopedAxRef(ref, generation);
	if (!parsed) throw new Error("interaction target ref is stale or invalid");
	return parsed;
}
export async function interactionDebuggee(item, scopeId) {
	if (scopeId === "r") return { tabId: item.tabId };
	const entry = childSessionEntries(item.tabId).find((candidate) => candidate.scopeId === scopeId);
	if (!entry) throw new Error("interaction target frame is stale or unavailable");
	const ready = await valueWithinRelayDeadline(entry.ready, SCROLL_TARGET_WAIT_MS);
	if (!ready.ok) throw new Error("interaction target frame is not ready");
	return { tabId: item.tabId, sessionId: entry.sessionId };
}

/** Exact (role, name) nodes in the document scope; used only for one-shot semantic re-anchor. */
async function exactAxMatches(item, debuggee, role, name, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Accessibility.getFullAXTree"), SCROLL_TARGET_WAIT_MS);
	assertOperation();
	if (!evaluated.ok || !Array.isArray(evaluated.value?.nodes)) return [];
	const matches = [];
	const seen = new Set();
	for (const node of evaluated.value.nodes) {
		if (node?.ignored === true || !Number.isInteger(node?.backendDOMNodeId)) continue;
		const nodeRole = typeof node.role?.value === "string" ? node.role.value.slice(0, 512) : "";
		const nodeName = typeof node.name?.value === "string" ? node.name.value.slice(0, 512) : "";
		if (nodeRole !== role || nodeName !== name) continue;
		if (seen.has(node.backendDOMNodeId)) continue;
		seen.add(node.backendDOMNodeId);
		matches.push({ backendNodeId: node.backendDOMNodeId, role: nodeRole, name: nodeName, states: axStates(node) });
	}
	return matches;
}

/** One-shot semantic re-anchor for a ref that vanished inside the same document generation. */
async function reanchorObservedRef(item, parsed, assertOperation) {
	const remembered = item.observationRefIndex instanceof Map ? item.observationRefIndex.get(parsed.ref) : undefined;
	if (!remembered) throw new Error("interaction target ref is stale or unavailable; refresh snapshot_visible");
	const debuggee = await interactionDebuggee(item, parsed.scopeId);
	const matches = await exactAxMatches(item, debuggee, remembered.role, remembered.name, assertOperation);
	if (matches.length === 0) throw new Error(`interaction target ref is stale; semantic re-anchor found no exact (${remembered.role}, "${remembered.name}") match; refresh snapshot_visible`);
	if (matches.length > 1) throw new Error(`interaction target ref is stale; semantic re-anchor is ambiguous (${matches.length} matches for ${remembered.role} "${remembered.name}"); refresh snapshot_visible`);
	const match = matches[0];
	const migrated = { ref: formatScopedAxRef(item.documentGeneration, parsed.scopeId, match.backendNodeId), backendNodeId: match.backendNodeId, scopeId: parsed.scopeId };
	const node = { ref: migrated.ref, role: match.role, name: match.name, states: match.states };
	item.lastObservationNodes = [...(Array.isArray(item.lastObservationNodes) ? item.lastObservationNodes.filter((candidate) => candidate?.ref !== node.ref) : []), node];
	return { parsed: migrated, node, reanchored: true };
}

async function resolveNode(item, parsed, assertOperation) {
	try {
		const node = observedInteractionNode(item.lastObservationNodes, parsed.ref);
		return { parsed, node, reanchored: false };
	} catch {
		return reanchorObservedRef(item, parsed, assertOperation);
	}
}

export async function interactionTarget(name, item, payload, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);
	const action = safeString(payload.action, "action", 32);
	if (!["click", "type", "scroll", "select", "keypress", "upload", ...BROWSER_POINTER_ACTIONS_V1.filter((value) => value !== "click")].includes(action)) throw new Error("interaction action invalid");
	if (action !== "upload" && payload.paths !== undefined) throw new Error("interaction paths require upload");
	if (action === "drag") {
		if (payload.dropRef === undefined) throw new Error("interaction drag requires dropRef");
		if (payload.key !== undefined || payload.modifiers !== undefined) throw new Error("interaction drag parameters invalid");
		if (["x", "y", "observationEpoch"].some((field) => payload[field] !== undefined)) throw new Error("interaction drag accepts refs, not coordinates");
	} else if (payload.dropRef !== undefined) throw new Error("interaction dropRef requires drag");
	if (action === "keypress") {
		if (!isBrowserKeyV1(payload.key)) throw new Error("interaction keypress key invalid");
		if (payload.modifiers !== undefined && normalizeModifiersV1(payload.modifiers) === undefined) throw new Error("interaction keypress modifiers invalid");
		if (["x", "y", "observationEpoch", "text", "replace", "option", "direction", "amount"].some((field) => payload[field] !== undefined)) throw new Error("interaction keypress parameters invalid");
	} else if (payload.key !== undefined) throw new Error("interaction key requires keypress");
	else if (payload.modifiers !== undefined) throw new Error("interaction modifiers require keypress");
	await assertOwned(item);
	if (action === "scroll") {
		const parsed = payload.targetRef === undefined ? undefined : interactionRef(payload.targetRef, item.documentGeneration);
		let resolved;
		let node;
		if (parsed !== undefined) {
			try {
				node = parsed === undefined ? undefined : observedInteractionNode(item.lastObservationNodes, parsed.ref);
				resolved = { parsed, node, reanchored: false };
			} catch {
				resolved = await reanchorObservedRef(item, parsed, assertOperation);
				node = resolved.node;
			}
		}
		const reanchored = resolved?.reanchored === true;
		const debuggee = await interactionDebuggee(item, parsed?.scopeId ?? "r");
		let scrollBackendNodeId = parsed?.backendNodeId;
		let scrollScope = parsed ? "anchor" : "viewport";
		if (!parsed) {
			const document = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.getDocument", { depth: 0 }), SCROLL_TARGET_WAIT_MS);
			if (document.ok && Number.isSafeInteger(document.value?.root?.backendNodeId)) scrollBackendNodeId = document.value.root.backendNodeId;
		} else {
			const anchor = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.resolveNode", { backendNodeId: parsed.backendNodeId }), SCROLL_TARGET_WAIT_MS);
			if (anchor.ok && typeof anchor.value?.object?.objectId === "string") {
				const selected = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.callFunctionOn", {
					objectId: anchor.value.object.objectId,
					functionDeclaration: interactionScrollTarget.toString(),
					returnByValue: false,
				}), SCROLL_TARGET_WAIT_MS);
				if (selected.ok && typeof selected.value?.result?.objectId === "string") {
					const described = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.describeNode", { objectId: selected.value.result.objectId }), SCROLL_TARGET_WAIT_MS);
					if (described.ok && Number.isSafeInteger(described.value?.node?.backendNodeId)) {
						scrollBackendNodeId = described.value.node.backendNodeId;
						scrollScope = "nearest";
					}
				}
			}
		}
		await assertOwned(item);
		const scrollTargetRef = Number.isSafeInteger(scrollBackendNodeId) ? formatScopedAxRef(item.documentGeneration, parsed?.scopeId ?? "r", scrollBackendNodeId) : undefined;
		return { action, parsed, node, debuggee, scrollBackendNodeId, scrollTargetRef, scrollScope, ...(reanchored ? { reanchored: true } : {}) };
	}
	if (action === "hover" || action === "dblclick" || action === "right_click") {
		// Same ref contract as click, without the editable/selectable role rules.
		const resolved = await resolveNode(item, interactionRef(payload.targetRef, item.documentGeneration), assertOperation);
		const { parsed, node, reanchored } = resolved;
		if (node.role === "document-text") throw new Error("document text ref is read-only");
		if (action === "hover" && payload.text !== undefined) throw new Error("interaction hover parameters invalid");
		await assertOwned(item);
		return { action, parsed, node, debuggee: await interactionDebuggee(item, parsed.scopeId), ...(reanchored ? { reanchored: true } : {}) };
	}
	if (action === "upload") {
		const resolved = await resolveNode(item, interactionRef(payload.targetRef, item.documentGeneration), assertOperation);
		const { parsed, node, reanchored } = resolved;
		if (node.role === "document-text") throw new Error("document text ref is read-only");
		if (!Array.isArray(payload.paths) || payload.paths.length === 0 || payload.paths.length > 10) throw new Error("interaction upload paths invalid");
		if (payload.paths.some((path) => typeof path !== "string" || path.length === 0)) throw new Error("interaction upload path invalid");
		await assertOwned(item);
		return { action, parsed, node, debuggee: await interactionDebuggee(item, parsed.scopeId), ...(reanchored ? { reanchored: true } : {}) };
	}
	if (action === "drag") {
		const resolved = await resolveNode(item, interactionRef(payload.targetRef, item.documentGeneration), assertOperation);
		const dropResolved = await resolveNode(item, interactionRef(payload.dropRef, item.documentGeneration), assertOperation);
		const { parsed, node, reanchored } = resolved;
		const dropParsed = dropResolved.parsed;
		const dropNode = dropResolved.node;
		for (const candidate of [node, dropNode]) if (candidate.role === "document-text") throw new Error("document text ref is read-only");
		if (parsed.scopeId !== dropParsed.scopeId) throw new Error("interaction drag refs must share one frame");
		await assertOwned(item);
		return { action, parsed, node, dropParsed, dropNode, debuggee: await interactionDebuggee(item, parsed.scopeId), ...(reanchored || dropResolved.reanchored ? { reanchored: true } : {}) };
	}
	if (action === "click" && payload.targetRef === undefined) {
		const debuggee = { tabId: item.tabId };
		const metrics = await layoutMetricsWithin(debuggee, assertOperation);
		const point = validateCoordinateBinding(item, payload, metrics);
		const hit = await coordinateHitTarget(debuggee, point, assertOperation);
		await assertOwned(item);
		return { action, coordinate: true, debuggee, point, hit };
	}
	const resolved = await resolveNode(item, interactionRef(payload.targetRef, item.documentGeneration), assertOperation);
	const { parsed, node, reanchored } = resolved;
	if (node.role === "document-text") throw new Error("document text ref is read-only");
	if (action === "type" && !["textbox", "searchbox", "combobox", "spinbutton"].includes(node.role)) throw new Error("interaction type target is not editable");
	if (action === "select" && !["combobox", "listbox"].includes(node.role)) throw new Error("interaction select target is not selectable");
	await assertOwned(item);
	return { action, parsed, node, debuggee: await interactionDebuggee(item, parsed.scopeId), ...(reanchored ? { reanchored: true } : {}) };
}
