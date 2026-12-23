// // Read operations: snapshot, read_full, console, network, screenshot, downloads.
import { parseConsoleCursorV1, sanitizeConsoleLevelV1, sanitizeConsoleLimitV1, sanitizeConsolePatternV1 } from "./console-buffer.js";
import { coordinateViewport, mintCoordinateObservation } from "./coordinate-click.js";
import { MAX_DOWNLOAD_RECORDS_V1, downloadOwnerAgentIdV1, downloadRecordV1, downloadRelativeFilenameV1 } from "./downloads.js";
import { parseNetworkCursorV1, sanitizeNetworkLimitV1, sanitizeNetworkPatternV1, sanitizeNetworkResourceTypeV1 } from "./network-buffer.js";
import { captureScreenshotWithin } from "./screenshot-capture.js";
import { DEFAULT_AGENT_ID } from "./session-principal.js";
import { attach } from "./relay-attach.js";
import { consoleCapture, enableConsoleCapture, enableNetworkCapture, networkCapture } from "./relay-capture.js";
import { fullObservation } from "./relay-full-read.js";
import { MAX_SCREENSHOT_BYTES } from "./relay-limits.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { observation } from "./relay-observation.js";
import { record } from "./relay-shared.js";
import { owned, sessionStates } from "./relay-state.js";
import { assertOwnedWithin } from "./relay-tabs.js";

export async function handleSnapshotOperationV1(state, payload, assertOperation) {
 const { name, item } = owned(state, payload.tabName); return observation(name, item, assertOperation, payload); }

export async function handleReadFullOperationV1(state, payload, assertOperation) {
 const { name, item } = owned(state, payload.tabName); return fullObservation(name, item, assertOperation); }

export async function handleConsoleOperationV1(state, payload, assertOperation) {

	const { name, item } = owned(state, payload.tabName);
	const level = payload.level === undefined ? undefined : sanitizeConsoleLevelV1(payload.level);
	if (payload.level !== undefined && level === undefined) throw new Error("console level invalid");
	const pattern = payload.pattern === undefined ? undefined : sanitizeConsolePatternV1(payload.pattern);
	if (payload.pattern !== undefined && pattern === undefined) throw new Error("console pattern invalid");
	const limit = sanitizeConsoleLimitV1(payload.limit);
	if (limit === undefined) throw new Error("console limit invalid");
	const sinceCursor = parseConsoleCursorV1(payload.sinceCursor);
	if (sinceCursor === undefined) throw new Error("console sinceCursor invalid");
	// A claimed tab starts capturing on the first console call, not on claim.
	await attach(item, assertOperation);
	await enableConsoleCapture(item, assertOperation);
	const page = consoleCapture.read(item.tabId, { level, pattern, limit, sinceCursor });
	return {
		schemaVersion: 1,
		kind: "rotom-browser-console",
		tabName: name,
		tabId: item.tabId,
		documentGeneration: item.documentGeneration,
		captureSince: new Date(page.captureSince).toISOString(),
		dropped: page.dropped,
		retained: page.retained,
		entries: page.entries,
		...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
	};
}

export async function handleNetworkOperationV1(state, payload, assertOperation) {

	const { name, item } = owned(state, payload.tabName);
	if (payload.failedOnly !== undefined && typeof payload.failedOnly !== "boolean") throw new Error("network failedOnly invalid");
	const pattern = payload.pattern === undefined ? undefined : sanitizeNetworkPatternV1(payload.pattern);
	if (payload.pattern !== undefined && pattern === undefined) throw new Error("network pattern invalid");
	const resourceType = payload.resourceType === undefined ? undefined : sanitizeNetworkResourceTypeV1(payload.resourceType);
	if (payload.resourceType !== undefined && resourceType === undefined) throw new Error("network resourceType invalid");
	const limit = sanitizeNetworkLimitV1(payload.limit);
	if (limit === undefined) throw new Error("network limit invalid");
	const sinceCursor = parseNetworkCursorV1(payload.sinceCursor);
	if (sinceCursor === undefined) throw new Error("network sinceCursor invalid");
	await attach(item, assertOperation);
	await enableNetworkCapture(item, assertOperation);
	const page = networkCapture.read(item.tabId, { failedOnly: payload.failedOnly === true, pattern, resourceType, limit, sinceCursor });
	return {
		schemaVersion: 1,
		kind: "rotom-browser-network",
		tabName: name,
		tabId: item.tabId,
		captureSince: new Date(page.captureSince).toISOString(),
		dropped: page.dropped,
		retained: page.retained,
		entries: page.entries,
		...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
	};
}

export async function handleScreenshotOperationV1(state, payload, assertOperation) {
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	await attach(item, assertOperation);
	await assertOwned(item);
	const debuggee = { tabId: item.tabId };
		// Bounded per command: a capture that never resolves is reported as a timeout that
	// releases the tab lock, instead of holding `hello`/`tabs`/`close` behind it.
	const { metricsBefore, captured, metricsAfter } = await captureScreenshotWithin({
		sendCommand: (method, parameters) => chrome.debugger.sendCommand(debuggee, method, parameters),
		assertOperation,
	});
	if (typeof captured?.data !== "string" || Math.ceil(captured.data.length * 3 / 4) > MAX_SCREENSHOT_BYTES) throw new Error("screenshot exceeds relay limit");
	const beforeViewport = coordinateViewport(metricsBefore);
	const afterViewport = coordinateViewport(metricsAfter);
	for (const key of ["width", "height", "pageX", "pageY", "scale"]) if (Math.abs(beforeViewport[key] - afterViewport[key]) > 0.5) throw new Error("screenshot viewport changed during capture");
	assertOperation();
	const binding = mintCoordinateObservation(item, metricsAfter);
	return { schemaVersion: 1, kind: "rotom-browser-screenshot", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, observationEpoch: binding.observationEpoch, viewport: binding.viewport, mimeType: "image/jpeg", data: captured.data };
}

export async function handleDownloadsOperationV1(state, payload, assertOperation) {

	// Read from Chrome, not from an in-memory buffer: a download outlives the worker.
	const agentId = state.agentId ?? DEFAULT_AGENT_ID;
	// Newest first, sorted here because Chrome rejects an `id` orderBy field.
	const found = await chrome.downloads.search({ limit: 200 });
	if (Array.isArray(found)) found.sort((left, right) => (right?.id ?? 0) - (left?.id ?? 0));
	assertOperation();
	const records = [];
	for (const item of Array.isArray(found) ? found : []) {
		const record = downloadRecordV1(item, agentId);
		if (record !== undefined) records.push(record);
		if (records.length >= MAX_DOWNLOAD_RECORDS_V1) break;
	}
	const blocked = (blockedDownloadsByAgentId.get(agentId) ?? []).slice(-MAX_DOWNLOAD_RECORDS_V1);
	return { schemaVersion: 1, kind: "rotom-browser-downloads", agentId, downloads: records, blocked };
}

function structuredExtract(kind, selector) {
	const root = (selector && document.querySelector(selector)) || document;
	const limit = 200;
	const text = (el, max = 200) => (el?.innerText ?? el?.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, max);
	if (kind === "table") return Array.from(root.querySelectorAll("table")).slice(0, 20).map((table) => ({
		caption: text(table.querySelector("caption"), 120),
		headers: Array.from(table.querySelectorAll("thead tr:last-child th, tr:first-child th")).slice(0, 20).map((cell) => text(cell, 120)),
		rows: Array.from(table.querySelectorAll("tbody tr")).slice(0, limit).map((row) => Array.from(row.querySelectorAll("th,td")).slice(0, 20).map((cell) => text(cell, 200))),
	}));
	if (kind === "links") return Array.from(root.querySelectorAll("a[href]")).slice(0, limit).map((link) => ({ text: text(link, 120), href: link.href }));
	if (kind === "forms") return Array.from(root.querySelectorAll("form")).slice(0, 20).map((form) => ({
		action: form.action, method: form.method,
		fields: Array.from(form.querySelectorAll("input,select,textarea,button")).slice(0, 50).map((field) => ({
			tag: field.tagName.toLowerCase(), type: field.type || undefined, name: field.name || undefined, id: field.id || undefined,
			label: text(field.labels?.[0], 120) || field.getAttribute("aria-label") || undefined,
			...(field.type === "password" ? {} : { value: field.value || undefined }),
			placeholder: field.getAttribute("placeholder") || undefined, required: field.required || undefined,
		})),
	}));
	if (kind === "list") return Array.from(root.querySelectorAll("ul,ol")).slice(0, 20).map((list) => ({
		ordered: list.tagName.toLowerCase() === "ol",
		items: Array.from(list.children).filter((child) => child.tagName === "LI").slice(0, limit).map((item) => text(item, 300)),
	}));
	return null;
}

function waitPredicate(input) {
	const { state, selector, text } = input;
	const visible = (element) => {
		if (!element) return false;
		const style = getComputedStyle(element);
		if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
		const rect = element.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	};
	if (state === "ready") return document.readyState === "complete";
	if (state === "visible") return Boolean(selector) && Array.from(document.querySelectorAll(selector)).some(visible);
	if (state === "hidden") return !selector || !Array.from(document.querySelectorAll(selector)).some(visible);
	const bodyText = (document.body?.innerText || "").toLowerCase();
	if (state === "text") return Boolean(text) && bodyText.includes(text.toLowerCase());
	if (state === "gone") return !text || !bodyText.includes(text.toLowerCase());
	return false;
}

const EXTRACT_KINDS_V1 = ["table", "forms", "links", "list"];
const WAIT_STATES_V1 = ["visible", "hidden", "text", "gone", "ready"];
const MAX_WAIT_FOR_MS_V1 = 30_000;

export async function handleExtractOperationV1(state, payload, assertOperation) {
	const { name, item } = owned(state, payload.tabName);
	if (!EXTRACT_KINDS_V1.includes(payload.extract)) throw new Error("extract kind invalid");
	const selector = payload.selector === undefined ? undefined : safeString(payload.selector, "selector", 256);
	if (payload.selector !== undefined && selector === undefined) throw new Error("extract selector invalid");
	await attach(item, assertOperation);
	const debuggee = { tabId: item.tabId };
	const evaluated = await valueWithinRelayDeadline(globalThis.chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
		expression: `(${structuredExtract.toString()})(${JSON.stringify(payload.extract)}, ${JSON.stringify(selector ?? null)})`,
		returnByValue: true, awaitPromise: false,
	}), 6_000);
	assertOperation();
	if (!evaluated.ok) throw new Error("extract timed out");
	if (evaluated.value?.exceptionDetails) throw new Error("extract failed on page");
	const value = evaluated.value?.result?.value;
	if (value === undefined || value === null) throw new Error("extract returned no data");
	return { schemaVersion: 1, kind: "rotom-browser-extract", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, extract: payload.extract, data: value };
}

export async function handleWaitForOperationV1(state, payload, assertOperation) {
	const { name, item } = owned(state, payload.tabName);
	const waitState = payload.waitState === undefined ? "visible" : payload.waitState;
	if (!WAIT_STATES_V1.includes(waitState)) throw new Error("wait_for state invalid");
	const selector = payload.selector === undefined ? undefined : safeString(payload.selector, "selector", 256);
	if (payload.selector !== undefined && selector === undefined) throw new Error("wait_for selector invalid");
	const text = payload.text === undefined ? undefined : safeString(payload.text, "text", 512);
	if (payload.text !== undefined && text === undefined) throw new Error("wait_for text invalid");
	if ((waitState === "visible" || waitState === "hidden") && selector === undefined) throw new Error("wait_for visible/hidden requires selector");
	if ((waitState === "text" || waitState === "gone") && text === undefined) throw new Error("wait_for text/gone requires text");
	const timeoutMs = payload.timeoutMs === undefined ? 5_000 : Number(payload.timeoutMs);
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_FOR_MS_V1) throw new Error("wait_for timeoutMs invalid");
	await attach(item, assertOperation);
	const debuggee = { tabId: item.tabId };
	const startedAt = Date.now();
	while (true) {
		assertOperation();
		const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
		const evaluated = await valueWithinRelayDeadline(globalThis.chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
			expression: `(${waitPredicate.toString()})(${JSON.stringify({ state: waitState, selector: selector ?? null, text: text ?? null })})`,
			returnByValue: true, awaitPromise: false,
		}), Math.min(remaining, 1_000));
		assertOperation();
		if (evaluated.ok && !evaluated.value?.exceptionDetails && evaluated.value?.result?.value === true) {
			return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, state: waitState, matched: true, timedOut: false, elapsedMs: Date.now() - startedAt };
		}
		if (Date.now() - startedAt >= timeoutMs) {
			return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, state: waitState, matched: false, timedOut: true, elapsedMs: Date.now() - startedAt };
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

export const blockedDownloadsByAgentId = new Map();
export function recordBlockedDownloadV1(agentId, reason) {
	const list = blockedDownloadsByAgentId.get(agentId) ?? [];
	list.push({ reason, at: Date.now() });
	if (list.length > MAX_DOWNLOAD_RECORDS_V1) list.splice(0, list.length - MAX_DOWNLOAD_RECORDS_V1);
	blockedDownloadsByAgentId.set(agentId, list);
}
/**
 * Redirect only downloads started by an agent-owned tab into `rotom/<agentId>/`.
 *
 * Anything ambiguous or foreign is left alone: the listener returns without calling
 * `suggest()`, so Chrome keeps the page's suggested name and the user's own layout.
 */
// Chrome's contract once the listener answered `true`: `suggest` must be called exactly
// once. Every branch that does not redirect therefore still answers with "keep Chrome's
// own name", and a guard makes a second call impossible.
export async function onDeterminingFilenameV1(item, suggest) {
	let answered = false;
	const answer = (payload) => {
		if (answered) return;
		answered = true;
		if (payload === undefined) suggest();
		else suggest(payload);
	};
	try {
		// Claimed tabs are included so the owner lookup can see that the page is the user's.
		const ownedTabs = [...sessionStates.values()].flatMap((state) => [...state.tabsByName.values()].map((ownedItem) => ({
			ownership: ownedItem.ownership,
			tabId: ownedItem.tabId,
			url: ownedItem.url,
			agentId: state.agentId ?? DEFAULT_AGENT_ID,
			// The main agent always may download; a child may only after it declared a lease
			// that allows it, so an undeclared child is a refusal, not a default yes.
			allowDownload: state.leaseToken === undefined ? true : state.allowDownload === true,
		})));
		const agentId = downloadOwnerAgentIdV1({ tabId: item?.tabId, referrer: item?.referrer }, ownedTabs);
		if (agentId === undefined) { answer(); return; }
		const owner = ownedTabs.find((candidate) => candidate.agentId === agentId);
		if (owner && owner.allowDownload === false) {
			recordBlockedDownloadV1(agentId, "download");
			try { await chrome.downloads.cancel(item.id); } catch { /* already gone */ }
			answer();
			return;
		}
		const filename = downloadRelativeFilenameV1({ agentId, suggestedFilename: typeof item?.filename === "string" ? item.filename : "" });
		if (filename === undefined) { answer(); return; }
		answer({ filename, conflictAction: "uniquify" });
	} catch { /* never block a download because our own bookkeeping failed */ answer(); }
}
