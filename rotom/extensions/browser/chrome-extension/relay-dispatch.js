// // Coordinate/geometry primitives, hit-tests and the background-activation guard.
import { validateCoordinateHit } from "./coordinate-click.js";
import { HIT_TEST_MAX_ATTEMPTS_V1, HIT_TEST_MAX_CHAIN_V1, HIT_TEST_RETRY_MS_V1, domRelationToHitV1, hitTestNodeFactsV1, modalOccluderV1, occlusionRefusalV1, occlusionVerdictV1, targetInteriorPointsV1 } from "./hit-test.js";
import { readInteractionTargetState } from "./interaction-target-state.js";
import { operationChrome } from "./operation-chrome.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { readInteractionSensitivity, sensitivityFromFactsV1 } from "./sensitive-actions.js";
import { rememberSpawnedTab } from "./spawned-tabs.js";
import { consumeMatchingWindowOpenSignal } from "./window-open-correlation.js";
import { BACKGROUND_ACTIVATION_GUARD_MS, CLICK_REVEAL_WAIT_MS, CLICK_TARGET_WAIT_MS, FULL_READ_VISIBLE_POLL_MS, FULL_READ_VISIBLE_WAIT_MS, TARGET_STATE_WAIT_MS } from "./relay-limits.js";
import { readVisibilityState } from "./relay-observation.js";
import { delay, record } from "./relay-shared.js";
import { focusCoordinator, spawnedTabOpeners, windowOpenGuardsByTabId } from "./relay-state.js";

export function quadBounds(quad) {
	if (!Array.isArray(quad) || quad.length < 8 || quad.some((value) => typeof value !== "number" || !Number.isFinite(value))) return undefined;
	const xs = [quad[0], quad[2], quad[4], quad[6]];
	const ys = [quad[1], quad[3], quad[5], quad[7]];
	return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}
export async function dispatchPoint(debuggee, backendNodeId, deadlineMs, revealTarget = false, requireTargetBox = false, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const command = async (method, parameters) => {
		const pending = chrome.debugger.sendCommand(debuggee, method, parameters);
		if (deadlineMs === undefined) return pending;
		const bounded = await valueWithinRelayDeadline(pending, deadlineMs);
		return bounded.ok ? bounded.value : undefined;
	};
	const geometry = async () => {
		const metrics = await command("Page.getLayoutMetrics");
		const viewport = metrics?.cssVisualViewport ?? metrics?.visualViewport;
		const width = Number(viewport?.clientWidth);
		const height = Number(viewport?.clientHeight);
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 2 || height <= 2) throw new Error("interaction viewport unavailable");
		if (backendNodeId === undefined) return { width, height };
		const model = await command("DOM.getBoxModel", { backendNodeId });
		return { width, height, bounds: quadBounds(model?.model?.border ?? model?.model?.content) };
	};
	let { width, height, bounds } = await geometry();
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 2 || height <= 2) throw new Error("interaction viewport unavailable");
	if (backendNodeId === undefined) return { x: width / 2, y: height / 2 };
	if (!bounds && requireTargetBox) throw new Error("interaction target geometry unavailable");
	if (!bounds && deadlineMs !== undefined) return { x: width / 2, y: height / 2 };
	if (!bounds) throw new Error("interaction target has no dispatch box");
	const visible = () => bounds.right > 1 && bounds.left < width - 1 && bounds.bottom > 1 && bounds.top < height - 1;
	if (!visible() && revealTarget) {
		const revealed = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.scrollIntoViewIfNeeded", { backendNodeId }), CLICK_REVEAL_WAIT_MS);
		if (!revealed.ok) throw new Error("interaction target could not be scrolled into the visible viewport");
		({ width, height, bounds } = await geometry());
		if (!bounds) throw new Error("interaction target has no dispatch box after scrolling into view");
	}
	const left = Math.max(1, bounds.left);
	const right = Math.min(width - 1, bounds.right);
	const top = Math.max(1, bounds.top);
	const bottom = Math.min(height - 1, bounds.bottom);
	if (right <= left || bottom <= top) throw new Error("interaction target is outside the visible viewport");
	return { x: (left + right) / 2, y: (top + bottom) / 2 };
}
export async function coordinateHitTarget(debuggee, point, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const located = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.getNodeForLocation", { x: Math.round(point.x), y: Math.round(point.y), includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }), CLICK_TARGET_WAIT_MS);
	if (!located.ok || !Number.isSafeInteger(located.value?.backendNodeId)) throw new Error("coordinate click hit-test found no DOM target");
	const described = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.describeNode", { backendNodeId: located.value.backendNodeId, depth: 0 }), CLICK_TARGET_WAIT_MS);
	if (!described.ok) throw new Error("coordinate click hit-test target could not be described");
	const hit = validateCoordinateHit({ backendNodeId: located.value.backendNodeId, nodeName: described.value?.node?.localName || described.value?.node?.nodeName });
	return hit;
}
// A hung CDP command holds the tab lock until the whole operation deadline, and structural
// operations queue behind it, so layout metrics get their own bound too.
export const LAYOUT_METRICS_WAIT_MS = 3_000;
/** `Page.getLayoutMetrics` with its own bound: a hung metrics call must not hold the tab lock. */
export async function layoutMetricsWithin(debuggee, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const bounded = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.getLayoutMetrics"), LAYOUT_METRICS_WAIT_MS);
	if (!bounded.ok) throw new Error("browser relay layout metrics timeout");
	assertOperation();
	return bounded.value;
}
export async function withFocusEmulation(debuggee, action, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	await chrome.debugger.sendCommand(debuggee, "Emulation.setFocusEmulationEnabled", { enabled: true });
	try { return await action(); }
	finally { await chrome.debugger.sendCommand(debuggee, "Emulation.setFocusEmulationEnabled", { enabled: false }); }
}
/**
 * Wait (bounded) until the tab reports `visible` after focus emulation. The answer is not
 * reported: if the page never becomes visible the read still runs and marks containers it
 * could not get a frame for as unconfirmed, which is the honest outcome.
 */
export async function waitForVisiblePage(item, assertOperation) {
	const startedAt = Date.now();
	for (;;) {
		if (await readVisibilityState(item, assertOperation) === "visible") return;
		if (Date.now() - startedAt >= FULL_READ_VISIBLE_WAIT_MS) return;
		await delay(FULL_READ_VISIBLE_POLL_MS);
	}
}
export async function withBackgroundActivationGuard(item, action, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const sourceTab = await chrome.tabs.get(item.tabId);
	if (!Number.isInteger(sourceTab?.windowId)) return { value: await action(), spawnedTabs: 0, restored: false };
	const tabsBefore = await chrome.tabs.query({});
	const knownTabIds = new Set(tabsBefore.map((tab) => tab.id).filter(Number.isInteger));
	const spawned = new Map();
	const windowOpenGuard = { signals: [] };
	assertOperation();
	// Anything the dispatch activates or focuses in this window is agent noise, not
	// the user moving around.
	focusCoordinator.markAgentActivity(BACKGROUND_ACTIVATION_GUARD_MS + 2_000);
	// A freshly started service worker has not seen any activation yet; seed the
	// record from the real active tab so the first dispatch still restores it.
	if (!focusCoordinator.userFocus()) await focusCoordinator.observeActiveTab(sourceTab.windowId);
	windowOpenGuardsByTabId.set(item.tabId, windowOpenGuard);
	let restorationChain = Promise.resolve();
	const restore = async () => {
		// Only the user's focus is restored; a window an agent opened for itself is
		// never brought forward.
		await focusCoordinator.restore();
		const relatedWindowIds = new Set([...[...spawned.values()].map((tab) => tab.windowId).filter(Number.isInteger)]);
		const userFocus = focusCoordinator.userFocus();
		for (const windowId of relatedWindowIds) {
			if (windowId === userFocus?.windowId) continue;
			try { const current = await chrome.windows.get(windowId); if (current.focused === true) await chrome.windows.update(windowId, { focused: false }); }
			catch { /* popup may already have closed */ }
		}
	};
	const queueRestore = () => { restorationChain = restorationChain.then(restore).catch(() => undefined); };
	const consumeWindowOpenSignal = (tab) => consumeMatchingWindowOpenSignal(windowOpenGuard.signals, tab, Date.now(), BACKGROUND_ACTIVATION_GUARD_MS + 1_000);
	const onCreated = (tab) => {
		try { assertOperation(); } catch { return; }
		if (!Number.isInteger(tab?.id)) return;
		const signalMatched = consumeWindowOpenSignal(tab);
		if (tab.openerTabId !== item.tabId && !signalMatched) return;
		spawned.set(tab.id, tab);
		rememberSpawnedTab(spawnedTabOpeners, tab.id, item.tabId);
		queueRestore();
	};
	chrome.tabs.onCreated.addListener(onCreated);
	try {
		const value = await action();
		await delay(BACKGROUND_ACTIVATION_GUARD_MS);
		for (const tab of await chrome.tabs.query({})) if (Number.isInteger(tab.id) && !knownTabIds.has(tab.id) && (tab.openerTabId === item.tabId || consumeWindowOpenSignal(tab))) { spawned.set(tab.id, tab); rememberSpawnedTab(spawnedTabOpeners, tab.id, item.tabId); }
		queueRestore();
		await restorationChain;
		return { value, spawnedTabs: spawned.size, restored: true };
	} finally {
		chrome.tabs.onCreated.removeListener(onCreated);
		if (windowOpenGuardsByTabId.get(item.tabId) === windowOpenGuard) windowOpenGuardsByTabId.delete(item.tabId);
	}
}
// 目标状态用派发前解析到的同一个 JS 对象读，不重新按 ref 查找：元素被移除、被替换
// 本身就是强证据，而重新查找会把这个信号抹掉。读不到就是 unknown，不是「没变」。
export async function interactionTargetObjectId(target, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	if (target.coordinate === true || target.parsed === undefined) return undefined;
	const resolved = await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "DOM.resolveNode", { backendNodeId: target.parsed.backendNodeId }), TARGET_STATE_WAIT_MS);
	return resolved.ok && typeof resolved.value?.object?.objectId === "string" ? resolved.value.object.objectId : undefined;
}
export async function interactionTargetState(debuggee, objectId, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	if (objectId === undefined) return undefined;
	const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.callFunctionOn", {
		objectId,
		functionDeclaration: readInteractionTargetState.toString(),
		returnByValue: true,
	}), TARGET_STATE_WAIT_MS);
	const value = evaluated.ok ? evaluated.value?.result?.value : undefined;
	return record(value) ? value : undefined;
}
/**
 * Facts about the interaction target, used to decide whether the user must confirm.
 * Coordinate clicks have no ref, so the probe runs on the hit-tested node instead.
 */
export async function interactionSensitivity(target, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const backendNodeId = target.coordinate === true ? target.hit?.backendNodeId : target.parsed?.backendNodeId;
	if (!Number.isSafeInteger(backendNodeId)) return undefined;
	const resolved = await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "DOM.resolveNode", { backendNodeId }), TARGET_STATE_WAIT_MS);
	if (!resolved.ok || typeof resolved.value?.object?.objectId !== "string") return undefined;
	const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
		objectId: resolved.value.object.objectId,
		functionDeclaration: readInteractionSensitivity.toString(),
		returnByValue: true,
	}), TARGET_STATE_WAIT_MS);
	assertOperation();
	const value = evaluated.ok ? evaluated.value?.result?.value : undefined;
	if (!record(value)) return undefined;
	return sensitivityFromFactsV1({ name: typeof value.name === "string" ? value.name : "", creditCardForm: value.creditCardForm === true });
}

/**
 * Backend node ids from `backendNodeId` up to the document root, bounded.
 *
 * `DOM.describeNode` answers with the node's parent as a frontend id, so one command per
 * level is enough and nothing has to be pushed into the DOM agent's node cache first.
 */
export async function domAncestorChainV1(debuggee, backendNodeId, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const chain = [];
	let parameters = { backendNodeId, depth: 0 };
	for (let depth = 0; depth < HIT_TEST_MAX_CHAIN_V1; depth += 1) {
		const described = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.describeNode", parameters), CLICK_TARGET_WAIT_MS);
		const node = described.ok ? described.value?.node : undefined;
		if (!Number.isSafeInteger(node?.backendNodeId) || node.backendNodeId < 1) break;
		chain.push(node.backendNodeId);
		if (!Number.isSafeInteger(node.parentId) || node.parentId < 1) break;
		parameters = { nodeId: node.parentId, depth: 0 };
	}
	return chain;
}

async function resolveDomRelationV1(chrome, debuggee, targetBackendNodeId, hitBackendNodeId) {
	const [targetObj, hitObj] = await Promise.all([
		valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.resolveNode", { backendNodeId: targetBackendNodeId }), CLICK_TARGET_WAIT_MS),
		valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.resolveNode", { backendNodeId: hitBackendNodeId }), CLICK_TARGET_WAIT_MS),
	]);
	const targetId = targetObj.ok ? targetObj.value?.object?.objectId : undefined;
	const hitId = hitObj.ok ? hitObj.value?.object?.objectId : undefined;
	if (typeof targetId !== "string" || typeof hitId !== "string") return undefined;
	try {
		const checked = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.callFunctionOn", {
			objectId: targetId,
			functionDeclaration: domRelationToHitV1.toString(),
			arguments: [{ objectId: hitId }],
			returnByValue: true,
		}), CLICK_TARGET_WAIT_MS);
		const relation = checked.ok ? checked.value?.result?.value : undefined;
		return relation === "self" || relation === "descendant" || relation === "ancestor" || relation === "unrelated" ? relation : undefined;
	} finally {
		void chrome.debugger.sendCommand(debuggee, "Runtime.releaseObject", { objectId: targetId }).catch(() => undefined);
		void chrome.debugger.sendCommand(debuggee, "Runtime.releaseObject", { objectId: hitId }).catch(() => undefined);
	}
}

/**
 * Hit-test the exact dispatch point.
 *
 * Returns undefined when the DOM cannot answer (no node at the point, or the agent refuses
 * the command). That is not occlusion evidence: the caller records it as `unavailable`
 * instead of refusing work that is probably fine.
 */
export async function hitTestPointV1(debuggee, point, targetBackendNodeId, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	// `includeUserAgentShadowDOM: false` lands on `<input>`/`<textarea>` themselves instead of
	// Chrome's internal `#editing-view-port` shadow `<div>`.
	const located = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.getNodeForLocation", {
		x: Math.round(point.x), y: Math.round(point.y), includeUserAgentShadowDOM: false, ignorePointerEventsNone: false,
	}), CLICK_TARGET_WAIT_MS);
	const hitBackendNodeId = located.ok ? located.value?.backendNodeId : undefined;
	if (!Number.isSafeInteger(hitBackendNodeId) || hitBackendNodeId < 1) return undefined;
	if (hitBackendNodeId === targetBackendNodeId) {
		return occlusionVerdictV1({ targetBackendNodeId, targetChain: [targetBackendNodeId], hit: { backendNodeId: hitBackendNodeId, chain: [hitBackendNodeId] } });
	}
	const described = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.describeNode", { backendNodeId: hitBackendNodeId, depth: 0 }), CLICK_TARGET_WAIT_MS);
	if (!described.ok) return undefined;
	const facts = hitTestNodeFactsV1(described.value?.node);
	const domRelation = await resolveDomRelationV1(chrome, debuggee, targetBackendNodeId, hitBackendNodeId);
	if (domRelation !== undefined) {
		assertOperation();
		if (domRelation === "self" || domRelation === "descendant" || domRelation === "ancestor") {
			return { occluded: false, relation: domRelation };
		}
		return occlusionVerdictV1({ targetBackendNodeId, targetChain: [targetBackendNodeId], hit: { backendNodeId: hitBackendNodeId, chain: [hitBackendNodeId], ...facts } });
	}
	const hitChain = await domAncestorChainV1(debuggee, hitBackendNodeId, assertOperation);
	const targetChain = await domAncestorChainV1(debuggee, targetBackendNodeId, assertOperation);
	assertOperation();
	return occlusionVerdictV1({ targetBackendNodeId, targetChain, hit: { backendNodeId: hitBackendNodeId, chain: hitChain, ...facts } });
}

/**
 * Refuse the dispatch while the point is covered.
 *
 * A covered point is often a toast that is already fading out, so the check is retried a
 * bounded number of times. A point that stays covered is a clean refusal: nothing was
 * dispatched, so the caller must not read it as an unknown outcome.
 */
export async function clearDispatchPointV1(debuggee, point, targetBackendNodeId, assertOperation) {
	let verdict;
	for (let attempt = 1; attempt <= HIT_TEST_MAX_ATTEMPTS_V1; attempt += 1) {
		verdict = await hitTestPointV1(debuggee, point, targetBackendNodeId, assertOperation);
		if (verdict === undefined || verdict.occluded !== true) return verdict;
		assertOperation();
		if (attempt < HIT_TEST_MAX_ATTEMPTS_V1) await delay(HIT_TEST_RETRY_MS_V1);
	}
	if (verdict !== undefined && !modalOccluderV1(verdict.occluder)) {
		const points = await targetInteriorPointsV1(debuggee, targetBackendNodeId, point, assertOperation).catch(() => []);
		for (const candidate of points) {
			const secondary = await hitTestPointV1(debuggee, candidate, targetBackendNodeId, assertOperation);
			if (secondary !== undefined && secondary.occluded !== true) return { ...secondary, point: candidate };
		}
	}
	throw new Error(occlusionRefusalV1(verdict.occluder, point));
}

/** Hit-test result for the effect record: relation name, or `unavailable`. */
export function hitTestRecordV1(verdict) {
	if (verdict === undefined) return "unavailable";
	return verdict.occluded === true ? "occluded" : verdict.relation;
}

/**
 * Hit-test a target that is not pressed at a point (typing).
 *
 * The target is scrolled into view first, exactly like `focus()` would, and a target with no
 * usable geometry reports `unavailable` instead of failing the write: `type` never needed a
 * box to work, and refusing an off-Screen target would be a new restriction, not a check.
 */
export async function hitTestTargetWithinV1(debuggee, backendNodeId, assertOperation) {
	let point;
	try { point = await dispatchPoint(debuggee, backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation); }
	catch (error) {
		// Operation retirement and CDP failures must not be mistaken for missing geometry.
		if (error instanceof Error && /geometry unavailable|no dispatch box|outside the visible viewport|could not be scrolled/u.test(error.message)) return "unavailable";
		throw error;
	}
	assertOperation();
	return hitTestRecordV1(await clearDispatchPointV1(debuggee, point, backendNodeId, assertOperation));
}
