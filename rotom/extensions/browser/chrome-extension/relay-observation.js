// // Accessibility/rendered-text observation and the bounded interaction readback.
import { invalidateCoordinateObservation } from "./coordinate-click.js";
import { operationChrome } from "./operation-chrome.js";
import { layoutRectsFromSnapshotV1, rankObservationCandidatesV1, viewportFromLayoutMetricsV1 } from "./observation-ranking.js";
import { MAX_PAGE_ALERTS, collectPageAlerts, pageAlertNodes } from "./page-alerts.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { collectRenderedText, utf8TextChunks } from "./rendered-text.js";
import { formatScopedAxRef } from "./scoped-ax-ref.js";
import { reportableRelayUrl } from "./tab-list-status.js";
import { attach, childSessionEntries } from "./relay-attach.js";
import { INTERACTION_READBACK_WAIT_MS, MAX_AX_NODES, MAX_INTERACTION_TEXT_NODES, MAX_QUERY_AX_NODES, MAX_TEXT_NODES, PAGE_ALERT_WAIT_MS, TEXT_NODE_BYTES } from "./relay-limits.js";
import { boundedText, delay, record } from "./relay-shared.js";
import { owned } from "./relay-state.js";

export function axValue(node, field) {
	const value = node?.[field]?.value;
	return typeof value === "string" ? boundedText(value) : "";
}
export function axStates(node) {
	const result = [];
	for (const property of Array.isArray(node.properties) ? node.properties : []) {
		if (!["checked", "disabled", "expanded", "focused", "invalid", "pressed", "readonly", "required", "selected"].includes(property?.name)) continue;
		const value = property?.value?.value;
		if (typeof value === "boolean" || typeof value === "string" || typeof value === "number") result.push(`${property.name}=${String(value).slice(0, 32)}`);
	}
	return result;
}
export function observationValue(name, item, tab, nodes, truncated, coverage = {}, visibilityState, ranking) {
	const observationEpoch = invalidateCoordinateObservation(item);
	return {
		schemaVersion: 1,
		kind: "rotom-browser-observation",
		tabName: name,
		tabId: item.tabId,
		documentGeneration: item.documentGeneration,
		observationEpoch,
		url: item.url,
		title: "",
		status: tab.status === "complete" ? "complete" : "loading",
		nodes,
		truncated,
		...(ranking === undefined ? {} : { ranking }),
		contentCoverage: coverage.contentCoverage === "scroll-end" ? "scroll-end" : "rendered-dom",
		contentComplete: coverage.contentComplete === true,
		...(visibilityState === undefined ? {} : { visibilityState }),
		...(Number.isSafeInteger(coverage.scanSteps) ? { scanSteps: coverage.scanSteps } : {}),
		...(Number.isSafeInteger(coverage.scannedContainers) ? { scannedContainers: coverage.scannedContainers } : {}),
		...(Number.isSafeInteger(coverage.scrolledContainers) ? { scrolledContainers: coverage.scrolledContainers } : {}),
	};
}
// 每个 scope（主文档 + 各子框架 CDP session）跑同一段扩展内置函数，永不接受模型提供的
// JavaScript。单个 scope 超时或失败只丢它自己那份，不阻塞其余 scope。
export async function scopedEvaluations(item, expression, deadlineMs, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const evaluate = async (debuggee) => {
		const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", { expression, returnByValue: true }), deadlineMs);
		return evaluated.ok ? evaluated.value?.result?.value : undefined;
	};
	const root = evaluate({ tabId: item.tabId }).then((value) => ({ scopeId: "r", value }));
	const children = childSessionEntries(item.tabId).map(async (entry) => {
		const ready = await valueWithinRelayDeadline(entry.ready, 1_000);
		if (!ready.ok) return undefined;
		return { scopeId: entry.scopeId, value: await evaluate({ tabId: item.tabId, sessionId: entry.sessionId }) };
	});
	const results = await Promise.all([root, ...children]);
	assertOperation();
	return results.filter((entry) => entry !== undefined);
}
export async function renderedTextSources(item, assertOperation) {
	const evaluated = await scopedEvaluations(item, `(${collectRenderedText.toString()})()`, 2_500, assertOperation);
	return {
		sources: evaluated.filter((entry) => typeof entry.value === "string" && entry.value).map((entry) => ({ scopeId: entry.scopeId, text: entry.value })),
		incomplete: evaluated.length !== 1 + childSessionEntries(item.tabId).length || evaluated.some((entry) => typeof entry.value !== "string"),
	};
}
/** `document.visibilityState` of the root document, or undefined when unreadable. */
export async function readVisibilityState(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true }), 1_500);
	const value = evaluated.ok ? evaluated.value?.result?.value : undefined;
	return value === "visible" || value === "hidden" ? value : undefined;
}
export async function pageAlertSources(item, assertOperation) {
	const evaluated = await scopedEvaluations(item, `(${collectPageAlerts.toString()})()`, PAGE_ALERT_WAIT_MS, assertOperation);
	return evaluated.filter((entry) => Array.isArray(entry.value) && entry.value.length > 0).map((entry) => ({ scopeId: entry.scopeId, alerts: entry.value }));
}
export function renderedTextNodes(item, sources, maxNodes) {
	const nodes = [];
	let truncated = false;
	const seen = new Set();
	for (const source of sources) {
		const chunked = utf8TextChunks(source.text, TEXT_NODE_BYTES, Math.max(1, maxNodes - nodes.length));
		truncated ||= chunked.truncated;
		for (let index = 0; index < chunked.chunks.length && nodes.length < maxNodes; index += 1) {
			const name = chunked.chunks[index];
			if (seen.has(name)) continue;
			seen.add(name);
			nodes.push({ ref: `txt_${item.documentGeneration}_${source.scopeId}_${index + 1}`, role: "document-text", name, states: ["read-only=true"] });
		}
		if (nodes.length >= maxNodes) { truncated = true; break; }
	}
	return { nodes, truncated };
}
export async function observation(name, item, assertOperation, payload = {}) {
	const query = {};
	for (const [key, max] of [["text", 256], ["role", 128]]) {
		if (payload[key] === undefined) continue;
		if (typeof payload[key] !== "string" || !payload[key].length || payload[key].length > max || payload[key].includes("\0")) throw new Error(`snapshot query ${key} invalid`);
		query[key] = payload[key];
	}
	const filtered = query.text !== undefined || query.role !== undefined;
	const needle = query.text?.toLowerCase();
	const matches = (role, name) => (query.role === undefined || query.role === role) && (needle === undefined || name.toLowerCase().includes(needle));
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	await attach(item, assertOperation);
	const tab = await chrome.tabs.get(item.tabId);
	if (!tab || tab.id !== item.tabId) throw new Error("owned tab lost");
	await delay(50);
	const target = (await chrome.debugger.getTargets()).find((candidate) => candidate.tabId === item.tabId && candidate.id === item.targetId && candidate.type === "page");
	if (!target || typeof target.url !== "string") throw new Error("owned debugger target identity changed");
	assertOperation();
	// A target can be briefly non-reportable (about:blank between creation and navigation,
	// or a chrome:// page). Keep the last reportable URL instead of failing the call.
	item.url = reportableRelayUrl(target.url) ?? item.url;
	const rootTreePromise = valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Accessibility.getFullAXTree", { depth: 64 }), 8_000);
	const childTreesPromise = Promise.all(childSessionEntries(item.tabId).map(async (entry) => {
		const ready = await valueWithinRelayDeadline(entry.ready, 1_000);
		if (!ready.ok) return undefined;
		const tree = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId, sessionId: entry.sessionId }, "Accessibility.getFullAXTree", { depth: 64 }), 2_000);
		return tree.ok ? { scopeId: entry.scopeId, nodes: Array.isArray(tree.value?.nodes) ? tree.value.nodes : [], incomplete: !Array.isArray(tree.value?.nodes) } : undefined;
	}));
	const includeText = !filtered || query.role === undefined || query.role === "document-text";
	// Geometry overlaps the AX/text reads instead of following them: on a page big enough to hit
	// the node budget, one extra round trip would otherwise be paid in full. It is speculative —
	// the result is discarded when nothing is dropped — and every read stays bounded.
	const geometryPromise = filtered ? undefined : observationGeometry(item, assertOperation).catch(() => undefined);
	const [rootTree, childTrees, textSources, visibilityState] = await Promise.all([rootTreePromise, childTreesPromise,
		includeText ? renderedTextSources(item, assertOperation) : { sources: [], incomplete: false },
		readVisibilityState(item, assertOperation)]);
	assertOperation();
	const rawNodes = (rootTree.ok && Array.isArray(rootTree.value?.nodes) ? rootTree.value.nodes : []).map((node) => ({ node, scopeId: "r" }));
	for (const child of childTrees) if (child) for (const node of child.nodes) rawNodes.push({ node, scopeId: child.scopeId });
	const nodes = [];
	const selection = filtered ? { ...query, sourceNodes: 0, scannedAxNodes: Math.min(rawNodes.length, MAX_QUERY_AX_NODES),
		scanTruncated: rawNodes.length > MAX_QUERY_AX_NODES || !rootTree.ok || !Array.isArray(rootTree.value?.nodes) || childTrees.some((child) => !child || child.incomplete), matchesTruncated: false } : undefined;
	const scanned = filtered ? rawNodes.slice(0, MAX_QUERY_AX_NODES) : rawNodes;
	// Missing child IDs expose depth/scan boundaries; no whole-DOM absence claim.
	const scannedIds = filtered ? new Set(scanned.map(({ node, scopeId }) => `${scopeId}:${node.nodeId}`)) : undefined;
	const seenBackendNodeIds = new Set();
	const accepted = [];
	for (const { node, scopeId } of scanned) {
		if (selection && node.childIds?.some((id) => !scannedIds.has(`${scopeId}:${id}`))) selection.scanTruncated = true;
		if (node?.ignored === true || !Number.isInteger(node?.backendDOMNodeId)) continue;
		const scopedBackendNodeId = `${scopeId}:${node.backendDOMNodeId}`;
		if (seenBackendNodeIds.has(scopedBackendNodeId)) continue;
		const role = axValue(node, "role");
		const nameValue = axValue(node, "name");
		if (!role && !nameValue) continue;
		seenBackendNodeIds.add(scopedBackendNodeId);
		accepted.push({ node, scopeId, role, name: nameValue });
	}
	let ranking;
	if (selection) {
		for (const record of accepted) {
			selection.sourceNodes += 1;
			if (!matches(record.role, record.name)) continue;
			if (nodes.length >= MAX_AX_NODES) { selection.matchesTruncated = true; continue; }
			nodes.push({ ref: formatScopedAxRef(item.documentGeneration, record.scopeId, record.node.backendDOMNodeId), role: record.role, name: record.name, states: axStates(record.node) });
		}
	} else {
		// Rank before limiting: same 600-node budget, but the viewport and the active surface
		// are emitted first instead of whatever happens to come first in AX order. Geometry
		// runs speculatively in parallel above and is only applied when the budget drops nodes.
		if (accepted.length <= MAX_AX_NODES) {
			for (const record of accepted) {
				nodes.push({ ref: formatScopedAxRef(item.documentGeneration, record.scopeId, record.node.backendDOMNodeId), role: record.role, name: record.name, states: axStates(record.node) });
			}
		} else {
			const geometry = await geometryPromise;
			assertOperation();
			const ranked = rankObservationCandidatesV1(accepted, geometry);
			for (const { record } of ranked.candidates.slice(0, MAX_AX_NODES)) {
				nodes.push({ ref: formatScopedAxRef(item.documentGeneration, record.scopeId, record.node.backendDOMNodeId), role: record.role, name: record.name, states: axStates(record.node) });
			}
			ranking = { ...ranked.report, emitted: Math.min(ranked.candidates.length, MAX_AX_NODES), droppedByBudget: Math.max(0, ranked.candidates.length - MAX_AX_NODES), complete: ranked.candidates.length <= MAX_AX_NODES && ranked.report.geometry === "dom-snapshot" };
		}
	}
	const text = renderedTextNodes(item, textSources.sources, MAX_TEXT_NODES);
	nodes.push(...(filtered ? text.nodes.filter((node) => matches(node.role, node.name)) : text.nodes));
	item.lastObservationNodes = nodes;
	if (selection) {
		selection.sourceNodes += text.nodes.length;
		selection.scanTruncated ||= text.truncated || textSources.incomplete;
		return { ...observationValue(name, item, tab, nodes, selection.scanTruncated || selection.matchesTruncated), selection };
	}
	return observationValue(name, item, tab, nodes, (rawNodes.length > MAX_AX_NODES) || text.truncated || !rootTree.ok, {}, visibilityState, ranking);
}
export async function interactionReadback(name, item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const tab = await chrome.tabs.get(item.tabId);
	const [textSources, alertSources] = await Promise.all([renderedTextSources(item, assertOperation), pageAlertSources(item, assertOperation)]);
	assertOperation();
	const text = renderedTextNodes(item, textSources.sources, MAX_INTERACTION_TEXT_NODES);
	// 提示排在正文之前：被校验拦下的表单，错误就是这次交互唯一重要的结果。
	const alerts = pageAlertNodes(item.documentGeneration, alertSources, MAX_PAGE_ALERTS);
	return observationValue(name, item, tab, [...alerts.nodes, ...text.nodes], text.truncated || alerts.truncated);
}
export async function boundedInteractionReadback(name, item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const readback = await valueWithinRelayDeadline(interactionReadback(name, item, assertOperation), INTERACTION_READBACK_WAIT_MS);
	assertOperation();
	if (readback.ok) return readback.value;
	const tab = await chrome.tabs.get(item.tabId);
	assertOperation();
	return observationValue(name, item, tab, [], true);
}
/**
 * Geometry for rank-before-limit: one DOMSnapshot for every laid-out node plus the viewport rect.
 * Any failure returns undefined so the caller falls back to document order and says so.
 */
export async function observationGeometry(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const [snapshot, metrics] = await Promise.all([
		valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "DOMSnapshot.captureSnapshot", { computedStyles: [], includePaintOrder: false }), 5_000),
		valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Page.getLayoutMetrics"), 2_500),
	]);
	if (!snapshot.ok) return undefined;
	const viewport = metrics.ok ? viewportFromLayoutMetricsV1(metrics.value) : undefined;
	return { rects: layoutRectsFromSnapshotV1(snapshot.value), viewport };
}
