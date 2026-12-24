// // The deferred devtools operation: evaluate in an isolated or main world, export
// // (screenshot/gif/pdf) and viewport override.
import { demonstrateOperationV1 } from "./relay-demonstrate.js";
import { invalidateCoordinateObservation } from "./coordinate-click.js";
import { evaluateInMainWorldV1, mainWorldNameV1 } from "./devtools-main-world.js";
import { MAX_DEVTOOLS_RESULT_BYTES_V1, MAX_EXPORT_HEIGHT_V1, MAX_EXPORT_WIDTH_V1, base64FromBytesV1, boundDevtoolsTextV1, bytesFromBase64V1, devtoolsEvaluateRecordV1, sanitizeDevtoolsExpressionV1, sanitizeDevtoolsWorldV1, sanitizeExportRequestV1, sanitizeViewportOverrideV1, viewportRecordV1 } from "./devtools-params.js";
import { operationChrome } from "./operation-chrome.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { attach } from "./relay-attach.js";
import { enableNetworkBodyCapture, networkCapture } from "./relay-capture.js";
import { DEVTOOLS_MAIN_WORLD_COMMAND_WAIT_MS, MAX_SCREENSHOT_BYTES, NETWORK_BODY_TEXT_MIME } from "./relay-limits.js";
import { MAX_TRACE_BYTES, RECORD_FPS, RECORD_MAX_FRAMES, RECORD_MAX_MS, TRACE_CHUNK_BYTES, TRACE_START_CATEGORIES, recordState, traceState } from "./relay-recording.js";
import { record, safeString } from "./relay-shared.js";
import { allSessionItems, focusCoordinator, owned } from "./relay-state.js";
import { assertOwnedWithin } from "./relay-tabs.js";

export function networkBodyEntryOriginV1(url, allowedOrigins) {
	let parsed;
	try { parsed = new URL(url); } catch { return { ok: false, policy: true, origin: "" }; }
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, policy: true, origin: parsed.origin };
	if (allowedOrigins === undefined) return { ok: false, policy: false, origin: parsed.origin };
	if (!Array.isArray(allowedOrigins) || allowedOrigins.length > 64 || allowedOrigins.some((origin) => typeof origin !== "string" || origin.length > 256)) throw new Error("devtools allowedOrigins invalid");
	return allowedOrigins.includes(parsed.origin) ? { ok: true, origin: parsed.origin } : { ok: false, policy: false, origin: parsed.origin };
}

/** Post-redirect body: first-hop and final response URLs must both pass; unknown final fails closed. */
export function networkBodyEntryOriginsV1(entry, allowedOrigins) {
	const initialUrl = typeof entry?.initialUrl === "string" ? entry.initialUrl : entry?.url;
	const responseUrl = typeof entry?.responseUrl === "string" ? entry.responseUrl : undefined;
	if (typeof initialUrl !== "string" || typeof responseUrl !== "string") return { ok: false, policy: true, origin: "" };
	const initial = networkBodyEntryOriginV1(initialUrl, allowedOrigins);
	return initial.ok ? networkBodyEntryOriginV1(responseUrl, allowedOrigins) : initial;
}

export async function handleDevtoolsOperationV1(state, payload, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const assertOwned = (item) => assertOwnedWithin(item, assertOperation);

	const { name, item } = owned(state, payload.tabName);
	const devtools = payload.devtools;
	const DEVTOOLS_OPERATIONS = ["evaluate", "viewport", "screenshot_export", "network_body", "trace_start", "trace_stop", "record_start", "record_stop", "demonstrate"];
	if (!DEVTOOLS_OPERATIONS.includes(devtools)) throw new Error("devtools operation invalid");
	const expression = devtools === "evaluate" ? sanitizeDevtoolsExpressionV1(payload.expression) : undefined;
	if (devtools === "evaluate" && expression === undefined) throw new Error("devtools expression invalid");
	const world = devtools === "evaluate" ? sanitizeDevtoolsWorldV1(payload.world) : undefined;
	if (devtools === "evaluate" && world === undefined) throw new Error("devtools world invalid");
	const viewport = devtools === "viewport" ? sanitizeViewportOverrideV1(payload.viewport) : undefined;
	if (devtools === "viewport" && viewport === undefined) throw new Error("devtools viewport invalid");
	const exportRequest = devtools === "screenshot_export" ? sanitizeExportRequestV1(payload) : undefined;
	if (devtools === "screenshot_export" && exportRequest === undefined) throw new Error("devtools screenshot request invalid");
	await attach(item, assertOperation);
	await assertOwned(item);
	const debuggee = { tabId: item.tabId };
	if (devtools === "demonstrate") return demonstrateOperationV1({ item, payload, assertOperation });
	if (devtools === "evaluate") {
		let evaluatedReply;
		if (world === "main") {
			// No `Runtime.enable`: reaching one main-world object does not justify streaming
			// every page console event for the rest of the attachment. The document is fetched
			// in a throwaway isolated world and resolved back into the frame's own world.
			const expired = Symbol("devtools-evaluate-timeout");
			let timer;
			try {
				const outcome = await Promise.race([
					evaluateInMainWorldV1({
						expression,
						worldName: mainWorldNameV1(),
						returnByValue: true,
						awaitPromise: payload.awaitPromise !== false,
						command: async (method, parameters) => {
							const reply = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, method, parameters), DEVTOOLS_MAIN_WORLD_COMMAND_WAIT_MS);
							if (!reply.ok) throw new Error(`devtools ${method} timed out`);
							return reply.value;
						},
					}),
					new Promise((resolve) => { timer = setTimeout(() => resolve(expired), 12_000); }),
				]);
				// A timed-out evaluate may still have run: report it as unknown, not as empty.
				if (outcome === expired) throw new Error("devtools evaluate timed out");
				evaluatedReply = { ok: true, value: outcome };
			}
			finally { if (timer !== undefined) clearTimeout(timer); }
		} else {
			// The isolated world is created per document; the main world needs no contextId.
			await chrome.debugger.sendCommand(debuggee, "Page.enable");
			const tree = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.getFrameTree"), 4_000);
			const frameId = tree.ok ? tree.value?.frameTree?.frame?.id : undefined;
			if (typeof frameId !== "string") throw new Error("devtools frame unavailable");
			// One isolated world per document, shared by every evaluate on that document.
			const created = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.createIsolatedWorld", { frameId, worldName: "rotom-devtools" }), 4_000);
			if (!created.ok || !Number.isInteger(created.value?.executionContextId)) throw new Error("devtools isolated world unavailable");
			const contextId = created.value.executionContextId;
			evaluatedReply = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
				expression,
				contextId,
				returnByValue: true,
				awaitPromise: payload.awaitPromise !== false,
				userGesture: false,
			}), 12_000);
			// A timed-out evaluate may still have run: report it as unknown, not as empty.
			if (!evaluatedReply.ok) throw new Error("devtools evaluate timed out");
		}
		assertOperation();
		const evaluated = devtoolsEvaluateRecordV1(evaluatedReply.value);
		return { schemaVersion: 1, kind: "rotom-browser-devtools", devtools: "evaluate", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, world, ...evaluated };
	}
	if (devtools === "record_start") {
		if (recordState.tabId !== undefined && !allSessionItems().some((candidate) => candidate.tabId === recordState.tabId)) {
			Object.assign(recordState, { tabId: undefined, startedAt: 0, lastSavedAt: 0, frames: [], bytes: 0, truncated: false, stopped: false });
		}
		if (recordState.tabId !== undefined) throw new Error(`devtools record already running on tab ${recordState.tabId}`);
		await attach(item, assertOperation);
		await assertOwned(item);
		await chrome.debugger.sendCommand(debuggee, "Page.enable");
		// Chrome only emits screencast frames for a visible, focused page. Focus is a
		// user-owned resource, so it is marked as agent activity and restored on stop.
		focusCoordinator.markAgentActivity(60_000);
		const tab = await chrome.tabs.get(item.tabId).catch(() => undefined);
		if (Number.isInteger(tab?.windowId)) {
			await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
			await chrome.tabs.update(item.tabId, { active: true }).catch(() => undefined);
		}
		await chrome.debugger.sendCommand(debuggee, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
		Object.assign(recordState, { tabId: item.tabId, startedAt: Date.now(), lastSavedAt: 0, frames: [], bytes: 0, truncated: false, stopped: false, seen: 0 });
		await chrome.debugger.sendCommand(debuggee, "Page.startScreencast", { format: "png", quality: 50, maxWidth: 320, maxHeight: 240, everyNthFrame: 1 });
		assertOperation();
		return { schemaVersion: 1, kind: "rotom-browser-devtools", devtools: "record_start", tabName: name, tabId: item.tabId, startedAt: new Date(recordState.startedAt).toISOString(), fps: RECORD_FPS, maxDurationMs: RECORD_MAX_MS, maxFrames: RECORD_MAX_FRAMES };
	}
	if (devtools === "record_stop") {
		if (recordState.tabId !== item.tabId) throw new Error("devtools record not running on this tab");
		recordState.stopped = true;
		await chrome.debugger.sendCommand(debuggee, "Page.stopScreencast").catch(() => undefined);
		await chrome.debugger.sendCommand(debuggee, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => undefined);
		// Give the user their focus back: the window change was only for the recording.
		await focusCoordinator.restore().catch(() => undefined);
		const frames = recordState.frames;
		const truncated = recordState.truncated;
		const seen = recordState.seen;
		const durationMs = Math.max(0, Date.now() - recordState.startedAt);
		Object.assign(recordState, { tabId: undefined, startedAt: 0, lastSavedAt: 0, frames: [], bytes: 0, truncated: false, stopped: false });
		// A page that never repaints yields no frames: say so instead of returning an
		// empty animation that looks like a successful recording.
		if (frames.length === 0) throw new Error(`devtools record captured no frames: 收到 ${seen} 帧事件，录制期间页面没有重绘`);
		assertOperation();
		return {
			schemaVersion: 1,
			kind: "rotom-browser-devtools",
			devtools: "record_stop",
			tabName: name,
			tabId: item.tabId,
			documentGeneration: item.documentGeneration,
			durationMs,
			fps: RECORD_FPS,
			truncated,
			frames: frames.map((frame) => ({ data: frame.data, atMs: frame.atMs })),
		};
	}
	if (devtools === "trace_start") {
		// A trace whose tab is gone can no longer be stopped: drop it instead of
		// blocking every later start for the rest of the worker's life.
		if (traceState.tabId !== undefined && !allSessionItems().some((candidate) => candidate.tabId === traceState.tabId)) {
			traceState.tabId = undefined;
			traceState.complete = undefined;
			traceState.stream = undefined;
		}
		if (traceState.tabId !== undefined) throw new Error(`devtools trace already running on tab ${traceState.tabId}`);
		await attach(item, assertOperation);
		await assertOwned(item);
		// Chrome rejects categories together with traceConfig: send only the config.
		await chrome.debugger.sendCommand(debuggee, "Tracing.start", { traceConfig: { includedCategories: TRACE_START_CATEGORIES, recordMode: "recordAsMuchAsPossible" }, transferMode: "ReturnAsStream" });
		assertOperation();
		traceState.tabId = item.tabId;
		traceState.startedAt = Date.now();
		traceState.stream = undefined;
		return { schemaVersion: 1, kind: "rotom-browser-devtools", devtools: "trace_start", tabName: name, tabId: item.tabId, startedAt: new Date(traceState.startedAt).toISOString(), categories: TRACE_START_CATEGORIES };
	}
	if (devtools === "trace_stop") {
		if (traceState.tabId !== item.tabId) throw new Error("devtools trace not running on this tab");
		const completed = new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("devtools trace completion timed out")), 30_000);
			traceState.complete = (params) => { clearTimeout(timer); resolve(params); };
		});
		await chrome.debugger.sendCommand(debuggee, "Tracing.end");
		const params = await completed;
		traceState.tabId = undefined;
		traceState.complete = undefined;
		const handle = traceState.stream;
		traceState.stream = undefined;
		if (typeof handle !== "string") throw new Error("devtools trace stream missing");
		// Read the stream in bounded chunks; one IO.read of a 30 MB trace would be one
		// unbounded command.
		const parts = [];
		let total = 0;
		const encoder = new TextEncoder();
		for (;;) {
			const chunk = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "IO.read", { handle, size: TRACE_CHUNK_BYTES }), 10_000);
			if (!chunk.ok) throw new Error("devtools trace read timed out");
			const data = typeof chunk.value?.data === "string" ? chunk.value.data : "";
			const bytes = chunk.value?.base64Encoded === true ? bytesFromBase64V1(data) : encoder.encode(data);
			if (bytes.length > 0) { parts.push(bytes); total += bytes.length; }
			if (total > MAX_TRACE_BYTES) { await chrome.debugger.sendCommand(debuggee, "IO.close", { handle }).catch(() => undefined); throw new Error("devtools trace too large"); }
			if (chunk.value?.eof === true || bytes.length === 0) break;
		}
		await chrome.debugger.sendCommand(debuggee, "IO.close", { handle }).catch(() => undefined);
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const part of parts) { merged.set(part, offset); offset += part.length; }
		assertOperation();
		return { schemaVersion: 1, kind: "rotom-browser-devtools", devtools: "trace_stop", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, bytes: total, dataLossOccurred: params?.dataLossOccurred === true, traceBase64: base64FromBytesV1(merged) };
	}
	if (devtools === "network_body") {
		const requestId = safeString(payload.requestId, "network requestId", 256);
		await enableNetworkBodyCapture(item, assertOperation);
		const capture = networkCapture.read(item.tabId, { limit: 200 });
		const entry = capture.entries.find((candidate) => candidate.requestId === requestId);
		if (entry === undefined) throw new Error("network body unavailable: 只能读取启用 network_body 之后发出的请求，先从 network 取新的 requestId");
		const entryOrigin = networkBodyEntryOriginsV1(entry, payload.allowedOrigins);
		if (!entryOrigin.ok) {
			if (entryOrigin.policy) throw new Error(`network body url policy rejected: ${entryOrigin.origin || "(unknown)"}`);
			return { schemaVersion: 1, kind: "needs-approval", tabName: name, origin: entryOrigin.origin, capability: "devtools", reason: "origin", message: `当前 lease 未授权读取 ${entryOrigin.origin || "(未知来源)"} 的响应体；需要父 agent 更新 lease 后重试。` };
		}
		const mimeType = typeof entry.mimeType === "string" ? entry.mimeType : "";
		if (!NETWORK_BODY_TEXT_MIME.test(mimeType) && mimeType.length > 0) throw new Error(`network body not text: ${mimeType.slice(0, 64)}`);
		const fetched = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Network.getResponseBody", { requestId }), 6_000);
		if (!fetched.ok) throw new Error("network body unavailable: 响应体已不在缓冲区里");
		const body = fetched.value?.body;
		if (typeof body !== "string") throw new Error("network body unavailable: 响应体为空");
		if (fetched.value?.base64Encoded === true) throw new Error("network body not text: 响应体是二进制编码");
		if (body.includes("\u0000")) throw new Error("network body not text: 响应体含 NUL 字节");
		const bounded = boundDevtoolsTextV1(body, MAX_DEVTOOLS_RESULT_BYTES_V1);
		assertOperation();
		return {
			schemaVersion: 1,
			kind: "rotom-browser-devtools",
			devtools: "network_body",
			tabName: name,
			tabId: item.tabId,
			documentGeneration: item.documentGeneration,
			requestId,
			url: entry.url,
			status: entry.status,
			mimeType,
			resourceType: entry.resourceType,
			bodyText: bounded.text,
			truncated: bounded.truncated,
			bytes: bounded.bytes,
			captureSince: new Date(capture.captureSince).toISOString(),
			note: "only requests issued after network_body was first enabled can be read",
		};
	}
	if (devtools === "screenshot_export") {
		let clip;
		if (exportRequest.fullPage) {
			const metrics = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.getLayoutMetrics"), 4_000);
			const size = metrics.ok ? metrics.value?.cssContentSize : undefined;
			const width = Math.ceil(size?.width ?? 0);
			const height = Math.ceil(size?.height ?? 0);
			if (!(width > 0 && height > 0)) throw new Error("devtools screenshot size unavailable");
			if (width > MAX_EXPORT_WIDTH_V1 || height > MAX_EXPORT_HEIGHT_V1) throw new Error("devtools screenshot too large");
			clip = { x: 0, y: 0, width, height, scale: 1 };
		}
		const captured = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.captureScreenshot", {
			format: exportRequest.format,
			...(exportRequest.format === "jpeg" ? { quality: exportRequest.quality } : {}),
			fromSurface: true,
			captureBeyondViewport: exportRequest.fullPage,
			...(clip === undefined ? {} : { clip }),
		}), 15_000);
		if (!captured.ok) throw new Error("devtools screenshot timed out");
		const data = captured.value?.data;
		if (typeof data !== "string" || data.length === 0) throw new Error("devtools screenshot data missing");
		// Exact decoded size: ceil(len*3/4) over-counts the base64 padding.
		const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
		const bytes = data.length / 4 * 3 - padding;
		if (bytes > MAX_SCREENSHOT_BYTES) throw new Error("devtools screenshot exceeds relay limit");
		assertOperation();
		return {
			schemaVersion: 1,
			kind: "rotom-browser-devtools",
			devtools: "screenshot_export",
			tabName: name,
			tabId: item.tabId,
			documentGeneration: item.documentGeneration,
			format: exportRequest.format,
			fullPage: exportRequest.fullPage,
			bytes,
			...(clip === undefined ? {} : { width: clip.width, height: clip.height }),
			data,
		};
	}
	if (viewport === "reset") {
		// width/height 0 is the documented way to disable the override; clearing alone
		// left the last size in place on this Chrome.
		await chrome.debugger.sendCommand(debuggee, "Emulation.setDeviceMetricsOverride", { width: 0, height: 0, deviceScaleFactor: 0, mobile: false });
		await chrome.debugger.sendCommand(debuggee, "Emulation.clearDeviceMetricsOverride").catch(() => undefined);
		await chrome.debugger.sendCommand(debuggee, "Emulation.setTouchEmulationEnabled", { enabled: false });
		// Chrome has no "clear UA" command; restore the browser's own UA instead of
		// sending an empty string, which it rejects as invalid.
		const version = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Browser.getVersion"), 2_000);
		if (version.ok && typeof version.value?.userAgent === "string") await chrome.debugger.sendCommand(debuggee, "Emulation.setUserAgentOverride", { userAgent: version.value.userAgent });
	} else {
		await chrome.debugger.sendCommand(debuggee, "Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor, mobile: viewport.mobile });
		await chrome.debugger.sendCommand(debuggee, "Emulation.setTouchEmulationEnabled", viewport.touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
		if (viewport.userAgent !== undefined) await chrome.debugger.sendCommand(debuggee, "Emulation.setUserAgentOverride", { userAgent: viewport.userAgent });
	}
	// Every coordinate and viewport measurement taken before this call is void.
	invalidateCoordinateObservation(item);
	assertOperation();
	return { schemaVersion: 1, kind: "rotom-browser-devtools", devtools: "viewport", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, observationEpoch: item.observationEpoch, ...viewportRecordV1(viewport) };
}
