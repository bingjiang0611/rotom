// Observation narrowing, delta and context: the three optional answers a model needs
// when a page is too big to read in one shot.
//
// All three are pure so the relay's own flow stays readable and so the honest-report rule
// (`contentComplete` is never claimed for a narrowed view) can be checked in one place.

/** Only `auto` may narrow; `full` is the default and keeps the whole rendered DOM. */
export const OBSERVATION_SCOPES_V1 = ["auto", "full"];
export const OBSERVATION_SCOPE_SELECTOR_V1 = "main, [role=\"main\"]";
/** Out-of-scope landmark roles worth naming: they are what a person would skip. */
export const OBSERVATION_OUTER_ROLES_V1 = { navigation: "nav", banner: "header", contentinfo: "footer", complementary: "aside", search: "search", form: "form" };
export const OBSERVATION_CONTEXT_MAX_V1 = 10;
export const OBSERVATION_CONTEXT_MAX_NODES_V1 = 60;
export const OBSERVATION_DIFF_MAX_ITEMS_V1 = 50;

const axRoleOf = (node) => typeof node?.role?.value === "string" ? node.role.value : undefined;

/** Every AX node id inside `rootId`, including the root, by walking `childIds`. */
function subtreeIdsV1(nodes, rootId) {
	const byId = new Map();
	for (const node of nodes) if (typeof node?.nodeId === "string") byId.set(node.nodeId, node);
	const ids = new Set();
	const stack = [rootId];
	while (stack.length > 0) {
		const id = stack.pop();
		if (ids.has(id)) continue;
		ids.add(id);
		const node = byId.get(id);
		if (Array.isArray(node?.childIds)) for (const child of node.childIds) if (typeof child === "string") stack.push(child);
	}
	return ids;
}

/**
 * Decide whether `auto` can narrow to a main region. One `main` node is the only safe case:
 * zero means the page did not declare one, several means the model cannot tell which one
 * carries the content it wants.
 */
export function mainScopePlanV1(rawNodes) {
	const nodes = Array.isArray(rawNodes) ? rawNodes.map((entry) => entry?.node ?? entry) : [];
	const mains = nodes.filter((node) => axRoleOf(node) === "main" && typeof node?.nodeId === "string");
	if (mains.length !== 1) return { applied: "none", reason: mains.length === 0 ? "no-main" : "multiple-main", omittedRegions: [] };
	const subtree = subtreeIdsV1(nodes, mains[0].nodeId);
	const omittedRegions = [];
	for (const [role, label] of Object.entries(OBSERVATION_OUTER_ROLES_V1)) {
		if (nodes.some((node) => axRoleOf(node) === role && !subtree.has(node.nodeId))) omittedRegions.push(label);
	}
	return { applied: "main", subtree, omittedRegions };
}

/** A main-subtree filter never claims completeness: the regions outside it are unread. */
export function scopedObservationCoverageV1(plan, coverage = {}) {
	if (plan?.applied !== "main") return coverage;
	return { ...coverage, contentComplete: false, scopeApplied: "main", omittedRegions: plan.omittedRegions };
}

/**
 * Delta against the previous observation of the same document. Refs are unique per document,
 * so they are the identity: two nodes with the same ref are the same element.
 */
export function observationDiffV1(previous, current, maxItems = OBSERVATION_DIFF_MAX_ITEMS_V1) {
	const key = (node) => `${node.ref}\u0000${node.role}\u0000${node.name}`;
	const previousByRef = new Map();
	for (const node of Array.isArray(previous) ? previous : []) previousByRef.set(node.ref, node);
	const currentRefs = new Set();
	const added = [];
	const changed = [];
	for (const node of Array.isArray(current) ? current : []) {
		currentRefs.add(node.ref);
		const before = previousByRef.get(node.ref);
		if (before === undefined) { added.push(node); continue; }
		if (key(before) !== key(node)) changed.push(node);
	}
	const removed = [];
	for (const node of Array.isArray(previous) ? previous : []) if (!currentRefs.has(node.ref)) removed.push(node);
	const clipped = added.length > maxItems || removed.length > maxItems || changed.length > maxItems;
	return { added: added.slice(0, maxItems), removed: removed.slice(0, maxItems), changed: changed.slice(0, maxItems), truncated: clipped };
}

/**
 * Indices to emit for a filtered read with `context` neighbours around each match.
 * Order is preserved and the cap is a hard one: dropping the far neighbours is reported,
 * never silently treated as a short page.
 */
export function contextWindowV1(matchIndexes, total, context, maxNodes = OBSERVATION_CONTEXT_MAX_NODES_V1) {
	const matches = new Set(matchIndexes);
	if (!Number.isSafeInteger(context) || context < 1) return { indexes: [...matchIndexes].sort((a, b) => a - b), expanded: 0, truncated: false };
	const wanted = new Set(matches);
	for (const index of matchIndexes) {
		for (let offset = 1; offset <= context; offset += 1) {
			if (index - offset >= 0 && index - offset < total) wanted.add(index - offset);
			if (index + offset >= 0 && index + offset < total) wanted.add(index + offset);
		}
	}
	const sorted = [...wanted].sort((a, b) => a - b);
	const kept = sorted.length > maxNodes ? sorted.filter((index) => matches.has(index)).concat(sorted.filter((index) => !matches.has(index)).slice(0, Math.max(0, maxNodes - matches.size))) : sorted;
	const final = [...new Set(kept)].sort((a, b) => a - b);
	return { indexes: final, expanded: final.filter((index) => !matches.has(index)).length, truncated: final.length < sorted.length };
}