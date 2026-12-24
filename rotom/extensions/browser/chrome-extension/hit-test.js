// Pre-dispatch occlusion check for ref-bound interactions.
//
// A ref proves that the page exposes a node, not that the node owns the pixel we are
// about to press. A fading toast, a sticky cookie bar or a password manager popover can
// cover the dispatch point while the ref still resolves, and the click would land on the
// overlay — a wrong element, reported as success. The relay therefore hit-tests the exact
// dispatch point right before the write and compares the node that owns the point with the
// target: only the target itself, one of its descendants or one of its ancestors counts as
// the same control.
//
// This is also the "visible, enabled, still there" check: `DOM.getNodeForLocation` resolves
// the live node at the point, so an element that moved away, was detached or is covered
// cannot pass it.

/** Actions that dispatch at a point (or at the resolved target) and must be hit-tested. */
import { operationChrome } from "./operation-chrome.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { CLICK_TARGET_WAIT_MS } from "./relay-limits.js";
import { delay } from "./relay-shared.js";

export const HIT_TEST_ACTIONS_V1 = Object.freeze(["click", "dblclick", "right_click", "hover", "type"]);

/** Bounded retries for a transient overlay such as a toast that is fading out. */
export const HIT_TEST_MAX_ATTEMPTS_V1 = 3;
export const HIT_TEST_RETRY_MS_V1 = 150;
/** Deepest ancestor walk when the hit node and the target are unrelated. */
export const HIT_TEST_MAX_CHAIN_V1 = 24;

const MAX_NODE_NAME_CHARS = 64;
const MAX_LABEL_CHARS = 128;
const MAX_ID_CHARS = 64;

/** `force: true` is the only way to skip the check, and it is never the default. */
export function hitTestRequiredV1(action, force) {
	return force !== true && HIT_TEST_ACTIONS_V1.includes(action);
}

function boundedString(value, max) {
	return typeof value === "string" ? value.slice(0, max) : "";
}

/**
 * Readable identity of a described node. `DOM.describeNode` returns attributes as a flat
 * [name, value, ...] list, and a page may repeat one; the first value wins.
 */
export function hitTestNodeFactsV1(node) {
	const attributes = Array.isArray(node?.attributes) ? node.attributes : [];
	const values = new Map();
	for (let index = 0; index + 1 < attributes.length; index += 2) {
		const name = typeof attributes[index] === "string" ? attributes[index].toLowerCase() : "";
		const value = attributes[index + 1];
		if (!name || typeof value !== "string" || values.has(name)) continue;
		values.set(name, value);
	}
	const localName = typeof node?.localName === "string" && node.localName.length > 0 ? node.localName : node?.nodeName;
	return {
		nodeName: boundedString(typeof localName === "string" ? localName.toLowerCase() : "", MAX_NODE_NAME_CHARS),
		role: boundedString(values.get("role"), MAX_NODE_NAME_CHARS),
		// Only labels the page itself published: no textContent, no value, no input data.
		label: boundedString(values.get("aria-label") ?? values.get("title") ?? values.get("name"), MAX_LABEL_CHARS),
		id: boundedString(values.get("id"), MAX_ID_CHARS),
		...(values.get("aria-modal") === "true" || values.get("aria-modal") === "1" ? { ariaModal: true } : {}),
		...(values.get("role") === "dialog" || values.get("role") === "alertdialog" ? { modal: true } : {}),
		...(typeof localName === "string" && localName.toLowerCase() === "dialog" ? { modal: true } : {}),
	};
}

/**
 * Verdict for one hit-test.
 *
 * `targetChain`/`hit.chain` are backendNodeIds ordered from the node to the document root.
 * A hit on an ancestor (an icon with `pointer-events: none` inside its button) and a hit on
 * a descendant (an inner `<span>` of the target) still activate the same control; anything
 * else is an occluder.
 */
export function occlusionVerdictV1({ targetBackendNodeId, targetChain, hit }) {
	if (!Number.isSafeInteger(targetBackendNodeId) || targetBackendNodeId < 1) throw new Error("hit-test target invalid");
	if (!Number.isSafeInteger(hit?.backendNodeId) || hit.backendNodeId < 1) throw new Error("hit-test node invalid");
	const chain = Array.isArray(hit.chain) ? hit.chain.filter((value) => Number.isSafeInteger(value) && value > 0) : [];
	const ancestors = Array.isArray(targetChain) ? targetChain.filter((value) => Number.isSafeInteger(value) && value > 0) : [];
	if (hit.backendNodeId === targetBackendNodeId) return { occluded: false, relation: "self" };
	if (chain.includes(targetBackendNodeId)) return { occluded: false, relation: "descendant" };
	if (ancestors.includes(hit.backendNodeId)) return { occluded: false, relation: "ancestor" };
	return {
		occluded: true,
		occluder: {
			backendNodeId: hit.backendNodeId,
			nodeName: boundedString(hit.nodeName, MAX_NODE_NAME_CHARS),
			role: boundedString(hit.role, MAX_NODE_NAME_CHARS),
			label: boundedString(hit.label, MAX_LABEL_CHARS),
			id: boundedString(hit.id, MAX_ID_CHARS),
			...(hit.ariaModal === true ? { ariaModal: true } : {}),
			...(hit.modal === true ? { modal: true } : {}),
		},
	};
}

/**
 * Refusal text for a target that stayed covered. It is a clean refusal: nothing was
 * dispatched, so the caller must not treat it as an unknown outcome.
 */
export function occlusionRefusalV1(occluder, point) {
	const identity = [occluder?.role || occluder?.nodeName || "element"];
	if (occluder?.label) identity.push(`"${occluder.label}"`);
	else if (occluder?.id) identity.push(`#${occluder.id}`);
	const coordinates = Number.isFinite(point?.x) && Number.isFinite(point?.y) ? ` at (${Math.round(point.x)}, ${Math.round(point.y)})` : "";
	return `interaction target is occluded${coordinates} by ${identity.join(" ")}; nothing was dispatched after ${HIT_TEST_MAX_ATTEMPTS_V1} attempts. Pass force: true to dispatch anyway.`;
}

/** A modal/dialog occluder is never bypassed by probing another interior point. */
export function modalOccluderV1(occluder) {
	if (!occluder) return false;
	return occluder.ariaModal === true || occluder.modal === true || occluder.nodeName === "dialog" || occluder.role === "dialog" || occluder.role === "alertdialog";
}

/** Target states that cannot receive the write at all; a disabled control ignores dispatch. */
export function hitTestRefusalForTargetStateV1(state) {
	if (state?.disabled !== true) return undefined;
	return "interaction target is disabled; nothing was dispatched. Remove the disabled condition or pass force: true to dispatch anyway.";
}

/**
 * Page-side containment probe (`this` is the target element, `hit` is the node at the click
 * point). Walks `parentNode` and shadow hosts (`getRootNode().host`), so `<button><span>`
 * and shadow children work without relying on CDP's optional `parentId`.
 */
export function domRelationToHitV1(hit) {
	if (!this || !hit) return "unrelated";
	if (this === hit) return "self";
	const containsCrossShadow = (ancestor, candidate) => {
		let current = candidate;
		for (let depth = 0; depth < 64 && current; depth += 1) {
			if (current === ancestor) return true;
			if (current.parentNode) { current = current.parentNode; continue; }
			const root = typeof current.getRootNode === "function" ? current.getRootNode() : null;
			current = root && root.host ? root.host : null;
		}
		return false;
	};
	if (containsCrossShadow(this, hit)) return "descendant";
	if (containsCrossShadow(hit, this)) return "ancestor";
	return "unrelated";
}

/** Secondary interior points of the target box, for a transparent backdrop that only covers the center. */
export async function targetInteriorPointsV1(debuggee, backendNodeId, center, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const model = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "DOM.getBoxModel", { backendNodeId }), CLICK_TARGET_WAIT_MS).catch(() => undefined);
	const quad = model?.ok ? (model.value?.model?.border ?? model.value?.model?.content) : undefined;
	if (!Array.isArray(quad) || quad.length < 8 || quad.some((value) => typeof value !== "number" || !Number.isFinite(value))) return [];
	const xs = [quad[0], quad[2], quad[4], quad[6]];
	const ys = [quad[1], quad[3], quad[5], quad[7]];
	const bounds = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
	const metrics = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.getLayoutMetrics"), CLICK_TARGET_WAIT_MS).catch(() => undefined);
	const viewport = metrics?.ok ? (metrics.value?.cssVisualViewport ?? metrics.value?.visualViewport) : undefined;
	const width = Number(viewport?.clientWidth);
	const height = Number(viewport?.clientHeight);
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 2 || height <= 2) return [];
	const left = Math.max(1, bounds.left);
	const right = Math.min(width - 1, bounds.right);
	const top = Math.max(1, bounds.top);
	const bottom = Math.min(height - 1, bounds.bottom);
	if (right - left < 4 || bottom - top < 4) return [];
	const points = [];
	for (const [xRatio, yRatio] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75], [0.5, 0.25], [0.5, 0.75]]) {
		const candidate = { x: Math.round(left + (right - left) * xRatio), y: Math.round(top + (bottom - top) * yRatio) };
		if (Math.abs(candidate.x - center.x) < 3 && Math.abs(candidate.y - center.y) < 3) continue;
		if (!points.some((point) => Math.abs(point.x - candidate.x) < 1 && Math.abs(point.y - candidate.y) < 1)) points.push(candidate);
	}
	assertOperation();
	return points;
}
