// // Console and network capture, the dialog record and the per-tab capture sets.
// // Everything here is memory only: a service-worker restart drops it.
import { consoleLevelFromTypeV1, createConsoleCaptureV1 } from "./console-buffer.js";
import { createDialogStateV1 } from "./dialog-state.js";
import { createNetworkCaptureV1 } from "./network-buffer.js";
import { operationChrome } from "./operation-chrome.js";
import { relayUrl as safeUrl } from "./tab-list-status.js";
import { MAX_NETWORK_BODY_RESOURCE_BYTES, MAX_NETWORK_BODY_TOTAL_BYTES } from "./relay-limits.js";

export const consoleCapture = createConsoleCaptureV1();
/** Whether Runtime/Log are enabled for this debugger attachment. */
export const consoleEnabledTabIds = new Set();
export function consoleTextFromRemoteObjects(args) {
	if (!Array.isArray(args)) return "";
	return args.map((argument) => {
		if (!argument || typeof argument !== "object") return "";
		if (typeof argument.value === "string") return argument.value;
		if (typeof argument.value === "number" || typeof argument.value === "boolean") return String(argument.value);
		if (argument.value === null) return "null";
		if (typeof argument.unserializableValue === "string") return argument.unserializableValue;
		if (typeof argument.description === "string") return argument.description;
		return argument.type === "undefined" ? "undefined" : "";
	}).filter((part) => part.length > 0).join(" ");
}
function safeEventUrl(value) {
	if (typeof value !== "string" || value.length === 0) return undefined;
	try { return safeUrl(value); }
	catch { return undefined; }
}
export function consoleStackFrames(stackTrace) {
	const frames = Array.isArray(stackTrace?.callFrames) ? stackTrace.callFrames : [];
	return frames.slice(0, 10).map((frame) => {
		const fn = typeof frame?.functionName === "string" && frame.functionName.length > 0 ? frame.functionName : "(anonymous)";
		const normalizedUrl = safeEventUrl(frame?.url);
		const where = normalizedUrl !== undefined ? `${normalizedUrl}:${Number.isInteger(frame.lineNumber) ? frame.lineNumber + 1 : 0}` : "<anonymous>";
		return `${fn} @ ${where}`;
	});
}
export function recordConsoleEvent(tabId, method, params) {
	if (method === "Runtime.consoleAPICalled") {
		const url = safeEventUrl(params?.stackTrace?.callFrames?.[0]?.url);
		consoleCapture.append(tabId, {
			level: consoleLevelFromTypeV1(params?.type),
			text: consoleTextFromRemoteObjects(params?.args),
			...(url !== undefined ? { url } : {}),
			...(Number.isInteger(params?.stackTrace?.callFrames?.[0]?.lineNumber) ? { lineNumber: params.stackTrace.callFrames[0].lineNumber + 1 } : {}),
			at: Number.isFinite(params?.timestamp) ? params.timestamp : Date.now(),
			source: "console",
			stack: consoleStackFrames(params?.stackTrace),
		});
		return;
	}
	if (method === "Runtime.exceptionThrown") {
		const details = params?.exceptionDetails;
		const description = typeof details?.exception?.description === "string" ? details.exception.description : typeof details?.text === "string" ? details.text : "";
		const url = safeEventUrl(details?.url);
		consoleCapture.append(tabId, {
			level: "error",
			text: description,
			...(url !== undefined ? { url } : {}),
			...(Number.isInteger(details?.lineNumber) ? { lineNumber: details.lineNumber + 1 } : {}),
			at: Number.isFinite(details?.timestamp) ? details.timestamp : Date.now(),
			source: "exception",
			stack: consoleStackFrames(details?.stackTrace),
		});
		return;
	}
	if (method === "Log.entryAdded") {
		const entry = params?.entry;
		const url = safeEventUrl(entry?.url);
		consoleCapture.append(tabId, {
			level: consoleLevelFromTypeV1(entry?.level),
			text: typeof entry?.text === "string" ? entry.text : "",
			...(url !== undefined ? { url } : {}),
			...(Number.isInteger(entry?.lineNumber) ? { lineNumber: entry.lineNumber + 1 } : {}),
			at: Number.isFinite(entry?.timestamp) ? entry.timestamp : Date.now(),
			source: typeof entry?.source === "string" ? entry.source : "log",
		});
	}
}
// Network capture keeps metadata only: no header, body or cookie is ever stored, and
// Network.enable below asks Chrome not to buffer response bodies at all.
export const networkCapture = createNetworkCaptureV1();
export const dialogState = createDialogStateV1();
// Last closed dialog per tab: readback evidence for the `dialog` action, not state.
export const dialogLastClosedByTabId = new Map();
export const networkEnabledTabIds = new Set();
// CDP timestamps are monotonic seconds since an arbitrary epoch, so they are kept only
// to measure duration; every reported time is wall clock from this side.
export const networkStartTimestamps = new Map();
// HTML5 drag-and-drop is not driven by mouse events: Chrome emits one interception with
// the dragged payload and the page then expects CDP drag events. One slot per tab, set
// only for the duration of a drag action.
export const dragInterceptionByTabId = new Map();
export function recordNetworkEvent(tabId, method, params) {
	if (method === "Network.requestWillBeSent") {
		if (typeof params?.requestId === "string" && Number.isFinite(params?.timestamp)) networkStartTimestamps.set(params.requestId, params.timestamp);
		const entry = networkCapture.started(tabId, {
			requestId: params?.requestId,
			url: safeEventUrl(params?.request?.url) ?? "",
			method: params?.request?.method,
			resourceType: params?.type,
			at: Date.now(),
		});
		// A redirect arrives as its own request; the flag is what lets aftermath count them
		// without a second probe. Still metadata only: no header or body is read.
		if (entry && params?.redirectResponse !== undefined) entry.redirected = true;
		return;
	}
	if (method === "Network.responseReceived") {
		networkCapture.responded(tabId, {
			requestId: params?.response?.requestId ?? params?.requestId,
			status: params?.response?.status,
			mimeType: params?.response?.mimeType,
			resourceType: params?.type,
			fromDiskCache: params?.response?.fromDiskCache,
			fromServiceWorker: params?.response?.fromServiceWorker,
		});
		return;
	}
	if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
		const start = networkStartTimestamps.get(params?.requestId);
		const durationMs = Number.isFinite(start) && Number.isFinite(params?.timestamp) ? (params.timestamp - start) * 1_000 : undefined;
		if (typeof params?.requestId === "string") networkStartTimestamps.delete(params.requestId);
		networkCapture.finished(tabId, {
			requestId: params?.requestId,
			at: Date.now(),
			...(durationMs === undefined ? {} : { durationMs }),
			...(method === "Network.loadingFailed" ? { failure: params?.errorText ?? "failed" } : {}),
		});
	}
}
/** Enable network metadata capture once per debugger attachment. */
// Response bodies need Chrome to keep them: re-enable with a small, explicit buffer. A tab
// that was already enabled loses its earlier bodies on purpose, so the caller is told that
// only requests issued after this call can be read.
export const networkBodyTabIds = new Set();
export async function enableNetworkBodyCapture(item, assertOperation = () => undefined) {
	if (networkBodyTabIds.has(item.tabId)) return;
	await globalThis.chrome.debugger.sendCommand({ tabId: item.tabId }, "Network.enable", { maxTotalBufferSize: MAX_NETWORK_BODY_TOTAL_BYTES, maxResourceBufferSize: MAX_NETWORK_BODY_RESOURCE_BYTES, maxPostDataSize: 0 });
	assertOperation();
	networkBodyTabIds.add(item.tabId);
	networkEnabledTabIds.add(item.tabId);
}
export async function enableNetworkCapture(item, assertOperation = () => undefined) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	if (networkEnabledTabIds.has(item.tabId)) return;
	// Zero-size buffers: Chrome keeps no response body for us to fetch by mistake.
	await chrome.debugger.sendCommand({ tabId: item.tabId }, "Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
	assertOperation();
	networkEnabledTabIds.add(item.tabId);
}
/** A tab that stops being attached or owned loses its capture instead of silently
 *  resuming with a gap; the next read reports a fresh `captureSince`. */
export function forgetConsoleTabV1(tabId) {
	consoleEnabledTabIds.delete(tabId);
	consoleCapture.reset(tabId);
	networkEnabledTabIds.delete(tabId);
	networkCapture.reset(tabId);
	// A dialog cannot survive its tab: leaving a record behind would block a future
	// tab that happens to reuse the id.
	dialogState.reset(tabId);
}
/** Enable console capture once per debugger attachment; claimed tabs wait for a call. */
export async function enableConsoleCapture(item, assertOperation = () => undefined) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	if (consoleEnabledTabIds.has(item.tabId)) return;
	await chrome.debugger.sendCommand({ tabId: item.tabId }, "Runtime.enable");
	await chrome.debugger.sendCommand({ tabId: item.tabId }, "Log.enable");
	assertOperation();
	consoleEnabledTabIds.add(item.tabId);
}
