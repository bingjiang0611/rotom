/** Roles whose nodes count as interactive controls for the inline interaction diff. */
export const INTERACTIVE_OBSERVATION_ROLES_V1 = new Set([
	"button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
	"menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider", "spinbutton", "treeitem",
	"PopUpButton", "ToggleButton", "disclosure triangle", "scrollbar",
]);
export const MAX_INTERACTION_DIFF_ITEMS_V1 = 20;
export const MAX_INTERACTION_DIFF_NODES_V1 = 200;
export const MAX_OBSERVATION_REF_INDEX_V1 = 1_000;

export function interactiveObservationNodesV1(nodes) {
	if (!Array.isArray(nodes)) return [];
	return nodes.filter((node) => node && typeof node === "object" && INTERACTIVE_OBSERVATION_ROLES_V1.has(node.role)).slice(0, MAX_INTERACTION_DIFF_NODES_V1);
}

/** Remember ref -> (role, name) for a bounded time so a re-render can be re-anchored semantically. */
export function rememberObservationRefsV1(item, nodes) {
	if (!item || !Array.isArray(nodes)) return;
	// New queries replace target membership instead of accumulating old refs.
	const index = new Map();
	for (const node of nodes) {
		if (!node || typeof node.ref !== "string") continue;
		index.set(node.ref, { role: typeof node.role === "string" ? node.role : "", name: typeof node.name === "string" ? node.name : "", documentGeneration: item.documentGeneration });
	}
	while (index.size > MAX_OBSERVATION_REF_INDEX_V1) index.delete(index.keys().next().value);
	item.observationRefIndex = index;
}

function diffKeyV1(node) {
	return `${node?.role ?? ""}\u0000${node?.name ?? ""}`;
}
function stateKeyV1(node) {
	return Array.isArray(node?.states) ? node.states.join("|") : "";
}
function diffNodeV1(node) {
	return { ref: String(node.ref), role: String(node.role), name: String(node.name), ...(Array.isArray(node.states) && node.states.length > 0 ? { states: node.states } : {}) };
}

/** Compact added/removed/changed interactive nodes. Matching prefers refs, then unique (role, name). */
export function diffInteractiveNodesV1(beforeNodes, afterNodes, maxItems = MAX_INTERACTION_DIFF_ITEMS_V1) {
	const before = Array.isArray(beforeNodes) ? beforeNodes : [];
	const after = Array.isArray(afterNodes) ? afterNodes : [];
	const beforeByRef = new Map(before.map((node) => [node.ref, node]));
	const afterByRef = new Map(after.map((node) => [node.ref, node]));
	const added = [];
	const removed = [];
	const changed = [];
	const matchedBefore = new Set();
	const matchedAfter = new Set();
	for (const [ref, node] of afterByRef) {
		const previous = beforeByRef.get(ref);
		if (previous === undefined) continue;
		matchedBefore.add(ref);
		matchedAfter.add(ref);
		if (stateKeyV1(previous) !== stateKeyV1(node) || previous.name !== node.name || previous.role !== node.role) changed.push(diffNodeV1(node));
	}
	const beforeByKey = new Map();
	const afterByKey = new Map();
	for (const node of before) if (!matchedBefore.has(node.ref)) { const key = diffKeyV1(node); beforeByKey.set(key, [...(beforeByKey.get(key) ?? []), node]); }
	for (const node of after) if (!matchedAfter.has(node.ref)) { const key = diffKeyV1(node); afterByKey.set(key, [...(afterByKey.get(key) ?? []), node]); }
	for (const node of after) {
		if (matchedAfter.has(node.ref)) continue;
		const candidates = beforeByKey.get(diffKeyV1(node));
		if (candidates?.length === 1 && (afterByKey.get(diffKeyV1(node))?.length ?? 0) === 1) {
			const previous = candidates[0];
			matchedBefore.add(previous.ref);
			if (stateKeyV1(previous) !== stateKeyV1(node)) changed.push(diffNodeV1(node));
			continue;
		}
		added.push(diffNodeV1(node));
	}
	for (const node of before) if (!matchedBefore.has(node.ref)) removed.push(diffNodeV1(node));
	const truncated = added.length > maxItems || removed.length > maxItems || changed.length > maxItems;
	return { added: added.slice(0, maxItems), removed: removed.slice(0, maxItems), changed: changed.slice(0, maxItems), truncated };
}

// Keep only the already-bounded rendered text, not another AX tree or page history.
export function observationTextBaseline(observation) {
	return {
		documentGeneration: observation.documentGeneration,
		observationEpoch: observation.observationEpoch,
		nodes: observation.nodes.filter((node) => node.role === "document-text"),
	};
}

export function compactInteractionReadback(observation, baseline) {
	if (!baseline || baseline.documentGeneration !== observation.documentGeneration || baseline.observationEpoch >= observation.observationEpoch) return observation;
	const previous = new Map(baseline.nodes.map((node) => [node.ref, node.name]));
	const nodes = observation.nodes.filter((node) => node.role !== "document-text" || previous.get(node.ref) !== node.name);
	const omittedUnchangedTextNodes = observation.nodes.length - nodes.length;
	if (!omittedUnchangedTextNodes) return observation;
	return {
		...observation,
		nodes,
		omittedUnchangedTextNodes,
		textBaselineEpoch: baseline.observationEpoch,
		// A delta is never a complete document, even when every chunk matched.
		contentComplete: false,
	};
}

export function observedInteractionNode(nodes, ref) {
	const node = Array.isArray(nodes) ? nodes.find((candidate) => candidate?.ref === ref) : undefined;
	if (!node) throw new Error("interaction target ref is stale or unavailable; refresh snapshot_visible");
	return node;
}
