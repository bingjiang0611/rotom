// Rank before limiting, for the rendered-DOM observation.
//
// The AX tree from CDP carries no geometry, so "is this in the viewport?" needs a second
// source. `DOMSnapshot.captureSnapshot` returns layout bounds keyed by backendNodeId in a
// single call, which is the same key the AX nodes expose. When that call fails we keep
// document order and say so, instead of pretending the ranking happened.
//
// Bands, lowest first. Within a band, document order is preserved exactly.
//   1 active modal/dialog + focused element and their direct semantic context
//   2 actionable controls intersecting the viewport
//   3 readable text/headings/form state intersecting the viewport
//   4 actionable controls within one screen of the viewport
//   5 readable text within one screen of the viewport
//   6 everything else that was laid out

export const RANK_ACTIONABLE_ROLES_V1 = new Set([
	"button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
	"menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
	"PopUpButton", "ToggleButton", "disclosure triangle", "scrollbar",
]);

const MODAL_ROLES_V1 = new Set(["dialog", "alertdialog"]);
const ROOT_SCOPE_ID_V1 = "r";
/** Empty structural wrappers carry no information; interactive roles are never in this set. */
export const STRUCTURAL_WRAPPER_ROLES_V1 = new Set(["generic", "none", "presentation"]);

/**
 * Drop empty generic/none/presentation wrappers from a flat observation node list.
 * Wrappers with a name or any state stay, so stateful or labelled containers are preserved
 * alongside every actionable control, heading, landmark, alert and text node.
 */
export function pruneStructuralWrappersV1(nodes) {
	if (!Array.isArray(nodes)) return [];
	return nodes.filter((node) => {
		if (!node || typeof node !== "object") return true;
		if (!STRUCTURAL_WRAPPER_ROLES_V1.has(node.role)) return true;
		if (typeof node.name === "string" && node.name.trim().length > 0) return true;
		if (Array.isArray(node.states) && node.states.length > 0) return true;
		return false;
	});
}

function hasVisibleBox(rect) {
	return rect !== undefined && rect.width > 0 && rect.height > 0;
}

function scopedKeyV1(record) {
	return `${record.scopeId}:${record.node.backendDOMNodeId}`;
}

/** backendNodeId -> rect from one DOMSnapshot, in the snapshot's own coordinate space. */
export function layoutRectsFromSnapshotV1(snapshot) {
	const document = Array.isArray(snapshot?.documents) ? snapshot.documents[0] : undefined;
	const backendNodeIds = document?.nodes?.backendNodeId;
	const nodeIndex = document?.layout?.nodeIndex;
	const bounds = document?.layout?.bounds;
	const rects = new Map();
	if (!Array.isArray(backendNodeIds) || !Array.isArray(nodeIndex) || !Array.isArray(bounds)) return rects;
	for (let index = 0; index < nodeIndex.length; index += 1) {
		const box = bounds[index];
		const backendNodeId = backendNodeIds[nodeIndex[index]];
		if (!Array.isArray(box) || box.length < 4 || !Number.isInteger(backendNodeId)) continue;
		const [x, y, width, height] = box.map(Number);
		if (![x, y, width, height].every(Number.isFinite)) continue;
		rects.set(backendNodeId, { x, y, width, height });
	}
	return rects;
}

/** The viewport rect in CSS px, or undefined when the metrics are unusable. */
export function viewportFromLayoutMetricsV1(metrics) {
	const viewport = metrics?.cssVisualViewport ?? metrics?.visualViewport;
	const width = Number(viewport?.clientWidth);
	const height = Number(viewport?.clientHeight);
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 2 || height <= 2) return undefined;
	return { x: Number(viewport?.pageX ?? 0), y: Number(viewport?.pageY ?? 0), width, height };
}

function overlaps(a, b) {
	if (!hasVisibleBox(a) || !hasVisibleBox(b)) return false;
	return a.x + a.width > b.x && a.x < b.x + b.width && a.y + a.height > b.y && a.y < b.y + b.height;
}

function bufferOf(viewport) {
	return {
		x: viewport.x - viewport.width,
		y: viewport.y - viewport.height,
		width: viewport.width * 3,
		height: viewport.height * 3,
	};
}

/** Direct semantic context: the node itself, its parent, and its children. */
function contextIdsV1(records, rects, rootScopeId) {
	const byId = new Map();
	for (const record of records) byId.set(`${record.scopeId}:${record.node.nodeId}`, record);
	const ids = new Set();
	const add = (record) => { if (record) ids.add(scopedKeyV1(record)); };
	for (const record of records) {
		const modal = MODAL_ROLES_V1.has(record.role);
		const focused = Array.isArray(record.node.properties) && record.node.properties.some((property) => property?.name === "focused" && property?.value?.value === true);
		if (!modal && !focused) continue;
		// Hidden/collapsed dialogs kept in the DOM must not hijack Band 1.
		if (modal && !focused && record.scopeId === rootScopeId && !hasVisibleBox(rects?.get(record.node.backendDOMNodeId))) continue;
		add(record);
		add(byId.get(`${record.scopeId}:${record.node.parentId}`));
		for (const childId of Array.isArray(record.node.childIds) ? record.node.childIds : []) add(byId.get(`${record.scopeId}:${childId}`));
		if (!modal) continue;
		// A visible modal owns its whole subtree: that is the surface the user is looking at.
		const stack = [record];
		const visited = new Set([`${record.scopeId}:${record.node.nodeId}`]);
		let steps = 0;
		while (stack.length > 0 && steps < 4000) {
			steps += 1;
			const current = stack.pop();
			for (const childId of Array.isArray(current.node.childIds) ? current.node.childIds : []) {
				const childKey = `${current.scopeId}:${childId}`;
				if (visited.has(childKey)) continue;
				const child = byId.get(childKey);
				if (!child) continue;
				visited.add(childKey);
				ids.add(scopedKeyV1(child));
				stack.push(child);
			}
		}
	}
	return ids;
}

/**
 * Stable six-band ranking over the accepted AX records.
 *
 * `records` keep document order; the result is that order re-sorted by band only, so a node
 * never jumps ahead of an equal-band sibling.
 */
export function rankObservationCandidatesV1(records, geometry) {
	const rects = geometry?.rects instanceof Map ? geometry.rects : undefined;
	const viewport = geometry?.viewport;
	const rootScopeId = typeof geometry?.rootScopeId === "string" && geometry.rootScopeId.length > 0 ? geometry.rootScopeId : ROOT_SCOPE_ID_V1;
	const priority = rects === undefined || viewport === undefined ? new Set() : contextIdsV1(records, rects, rootScopeId);
	const buffer = viewport === undefined ? undefined : bufferOf(viewport);
	const bands = [0, 0, 0, 0, 0, 0];
	let focusedInViewport;
	const ranked = records.map((record, index) => {
		// DOMSnapshot.documents[0] belongs strictly to the main document; subframe nodes share
		// independent backendDOMNodeId sequences and must never inherit main-document rects.
		const rect = record.scopeId === rootScopeId ? rects?.get(record.node.backendDOMNodeId) : undefined;
		const actionable = RANK_ACTIONABLE_ROLES_V1.has(record.role);
		const focused = Array.isArray(record.node.properties) && record.node.properties.some((property) => property?.name === "focused" && property?.value?.value === true);
		const visible = hasVisibleBox(rect);
		let band;
		if (viewport === undefined || !visible) band = 6;
		else if (priority.has(scopedKeyV1(record))) band = 1;
		else if (overlaps(rect, viewport)) band = actionable ? 2 : 3;
		else if (buffer !== undefined && overlaps(rect, buffer)) band = actionable ? 4 : 5;
		else band = 6;
		// Self-check for the coordinate assumption: a focused, visible field must land in the
		// viewport. A false here means the two geometry sources disagree and the ranking is junk.
		if (focused && visible) focusedInViewport = viewport !== undefined && overlaps(rect, viewport);
		bands[band - 1] += 1;
		return { record, index, band };
	});
	ranked.sort((left, right) => (left.band === right.band ? left.index - right.index : left.band - right.band));
	return {
		candidates: ranked,
		report: {
			basis: "rank-before-limit",
			geometry: viewport === undefined || rects === undefined ? "unavailable" : "dom-snapshot",
			viewport: viewport === undefined ? null : { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height },
			priorityNodes: priority.size,
			candidates: records.length,
			bands,
			focusedInViewport,
		},
	};
}