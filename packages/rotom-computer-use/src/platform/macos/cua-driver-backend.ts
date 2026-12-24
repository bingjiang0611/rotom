/**
 * Pluggable macOS backend adapter for a private `cua-driver` daemon.
 *
 * Default `auto` uses `cua-driver` only when its binary is present and both
 * Accessibility and Screen Recording are granted to CuaDriver.app; otherwise it
 * falls back to the Swift helper. `PI_COMPUTER_USE_BACKEND=helper|cua-driver`
 * selects either backend explicitly.
 *
 * Wire protocol: newline-delimited JSON over a per-client private Unix socket
 * against `cua-driver serve --no-overlay --no-permissions-gate --socket <path>`.
 * Requests are `{"method":"call","name":"<tool>","args":{...}}`; responses are
 * `{"ok":true,"result":{"content":[...],"structuredContent":{...}}}` or
 * `{"ok":false,"error":"...","exit_code":N}`. Tool-level failures arrive as
 * `result.isError === true` with `structuredContent.code`.
 */
import { createHash } from "node:crypto";
import {
	CuaDriverClient,
	CuaDriverRpcError,
	type CuaDriverRequestOptions,
} from "./cua-driver-client.ts";
import { createActPerformer, createToolRunner } from "./cua-driver-actions.ts";
import { createCuaDriverQueryMethods } from "./cua-driver-methods.ts";
import {
	CUA_DRIVER_BINARY_ENV,
	CUA_DRIVER_EMBEDDED_ENV,
	CUA_DRIVER_ENV,
	buildRawOutlineNodes,
	deliverWithTwoTierFallback,
	imageFromResult,
	isRecord,
	normalizeDeliveryMode,
	parseApps,
	parsePidFromRootRef,
	parseRoots,
	parseWindowIdFromRootRef,
	type CuaApp,
	type CuaWindow,
	type ForegroundSnapshot,
	type LookMeta,
} from "./cua-driver-protocol.ts";
import { parseLookResponse, type LookResponse } from "../../outline.ts";
import type { OpenTarget } from "../../open-target.ts";
import { toFiniteNumber, toOptionalString } from "../coerce.ts";
import type {
	HelperActResult,
	PlatformActRequest,
	PlatformApp,
	PlatformAppLaunchResult,
	PlatformClipboardSnapshot,
	PlatformFocusWindowResult,
	PlatformFrontmostResult,
	PlatformObserveRequest,
	PlatformReadTextRequest,
	PlatformReadTextResponse,
	PlatformRoot,
	PlatformRootQuery,
	PlatformTarget,
	PlatformWaitForRequest,
	PlatformWaitForResponse,
} from "../types.ts";

export {
	CUA_DRIVER_SERVE_BASE_ARGS,
	CuaDriverClient,
	CuaDriverEmbeddedClient,
	CuaDriverRpcError,
	CuaDriverToolError,
	cuaDriverServeArgs,
	type CuaDriverChildLike,
	type CuaDriverClientOptions,
	type CuaDriverRequestOptions,
	type CuaDriverSpawnOptions,
	type CuaDriverToolResult,
} from "./cua-driver-client.ts";

export {
	CUA_DRIVER_BINARY_ENV,
	CUA_DRIVER_EMBEDDED_ENV,
	CUA_DRIVER_ENV,
	backgroundNeedsForeground,
	deliverWithTwoTierFallback,
	findCuaDriverBinary,
	requestedMacosBackend,
	selectMacosBackendKind,
	type ExecutableProbe,
	type ForegroundSnapshot,
	type MacosBackendKind,
	type MacosBackendSelection,
	type TwoTierDeliveryDeps,
	type TwoTierDeliveryResult,
} from "./cua-driver-protocol.ts";

export {
	cuaDriverPermissionError,
	checkCuaDriverPermissions,
	type CuaDriverPermissionStatus,
} from "./cua-driver-permissions.ts";

export {
	activateMacosCuaBackend,
	type ActivateCuaDriverOptions,
	type CuaActivationFallbackReason,
	type CuaDriverActivationResult,
} from "./cua-driver-activation.ts";

export { inspectOpenTargetUrl, type RawCuaElement } from "./cua-driver-methods.ts";

/** Optional high-level backend surface implemented over a running RPC client. */
export interface CuaDriverBackend {
	readonly name: "macos";
	shutdown(): Promise<void>;
	listApps(signal?: AbortSignal): Promise<PlatformApp[]>;
	listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]>;
	getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult>;
	restoreFrontmost(frontmost: PlatformFrontmostResult, signal?: AbortSignal): Promise<void>;
	focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult>;
	observe(request: PlatformObserveRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse>;
	act(request: PlatformActRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult>;
	actBatch(requests: PlatformActRequest[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult>;
	inspectOpenTarget(request: { lookId: string; pid: number; ref: string }, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<OpenTarget>;
	readText(request: PlatformReadTextRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformReadTextResponse>;
	waitFor(request: PlatformWaitForRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PlatformWaitForResponse>;
	clipboardSnapshot(signal?: AbortSignal): Promise<PlatformClipboardSnapshot>;
	clipboardRestore(snapshot: PlatformClipboardSnapshot, signal?: AbortSignal): Promise<void>;
	launchApp(request: { bundleId?: string; name?: string; urls?: string[]; createsNewApplicationInstance?: boolean }, signal?: AbortSignal): Promise<PlatformAppLaunchResult>;
}

export function createCuaDriverBackend(client: CuaDriverClient): CuaDriverBackend {
	const looks = new Map<string, LookMeta>();
	const clipboardDigests = new WeakMap<PlatformClipboardSnapshot, { text: string; hash: string }>();
	const clipboardDigestType = "rotom.clipboard.sha256";
	const hashClipboardText = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
	const rememberLook = (look: LookResponse, pid: number | undefined, windowId: number | undefined): void => {
		if (!look.parsedOutline) return;
		looks.delete(look.lookId);
		looks.set(look.lookId, { pid, windowId, outline: look.parsedOutline });
		while (looks.size > 16) {
			const oldest = looks.keys().next().value;
			if (typeof oldest !== "string") break;
			looks.delete(oldest);
		}
	};
	const resolveLook = (lookId: string): LookMeta | undefined => looks.get(lookId) ?? [...looks.values()].at(-1);
	const resolveWireRef = (lookId: string, ref: string): string | undefined => {
		if (/^s[0-9a-f]{8}:\d+$/.test(ref)) return ref;
		return resolveLook(lookId)?.outline.refToWireRef.get(ref);
	};
	const resolvePidWindow = async (target: PlatformTarget, signal?: AbortSignal): Promise<{ pid?: number; windowId?: number }> => {
		let pid = target.pid ?? parsePidFromRootRef(target.rootRef);
		const windowId = target.windowId ?? parseWindowIdFromRootRef(target.rootRef);
		if (pid === undefined && windowId !== undefined) {
			const sc = await client.request<{ windows?: CuaWindow[] }>("list_windows", {}, { signal }).catch(() => undefined);
			const found = sc?.windows?.find((window) => Math.trunc(toFiniteNumber(window.window_id, -1)) === windowId);
			if (found && Number.isFinite(found.pid)) pid = Math.trunc(found.pid!);
		}
		return { pid, windowId };
	};
	const clipboardSnapshot = async (signal?: AbortSignal): Promise<PlatformClipboardSnapshot> => {
		const sc = await client.request<{ text?: string; types?: string[] }>("clipboard_read", { include_text: true }, { signal }).catch((): { text?: string; types?: string[] } => ({}));
		const text = typeof sc?.text === "string" ? sc.text : undefined;
		const bytes = text === undefined ? 0 : Buffer.byteLength(text, "utf8");
		const hash = text === undefined ? undefined : hashClipboardText(text);
		// Stored snapshots carry only a digest, never the plaintext, so logging or
		// persisting a foreground snapshot cannot leak the clipboard.
		const snapshot: PlatformClipboardSnapshot = {
			changeCount: 0,
			totalBytes: bytes,
			items: hash === undefined
				? []
				: [{ types: [{ type: clipboardDigestType, dataBase64: Buffer.from(hash, "utf8").toString("base64") }] }],
		};
		if (text !== undefined && hash !== undefined) clipboardDigests.set(snapshot, { text, hash });
		return snapshot;
	};
	const clipboardRestore = async (snapshot: PlatformClipboardSnapshot, signal?: AbortSignal): Promise<void> => {
		const saved = clipboardDigests.get(snapshot);
		if (!saved) return;
		let current: { text?: string };
		try {
			current = await client.request<{ text?: string }>("clipboard_read", { include_text: true }, { signal });
		} catch {
			return;
		}
		const currentText = typeof current?.text === "string" ? current.text : undefined;
		// The user changed the clipboard during the foreground action: leave it alone.
		if (currentText === undefined || hashClipboardText(currentText) !== saved.hash) return;
		await client.request("clipboard_write", { text: saved.text }, { signal });
	};
	const getFrontmost = async (signal?: AbortSignal): Promise<PlatformFrontmostResult> => {
		const sc = await client.request<{ apps?: CuaApp[] }>("list_apps", {}, { signal });
		const active = parseApps(sc).find((app) => app.isFrontmost);
		if (!active) throw new Error("No frontmost app was available for screenshot targeting.");
		const windowsSc = await client.request<{ windows?: CuaWindow[] }>("list_windows", { pid: active.pid }, { signal }).catch(() => ({ windows: [] }));
		const window = (windowsSc.windows ?? [])
			.filter((raw) => toFiniteNumber(raw?.layer, 0) === 0 && raw?.is_on_screen === true)
			.sort((a, b) => toFiniteNumber(b?.z_index, 0) - toFiniteNumber(a?.z_index, 0))[0];
		return {
			appName: active.appName,
			bundleId: active.bundleId,
			pid: active.pid,
			windowTitle: toOptionalString(window?.title),
			windowId: Number.isFinite(window?.window_id) ? Math.trunc(window!.window_id!) : undefined,
		};
	};
	const restoreFrontmost = async (frontmost: PlatformFrontmostResult, signal?: AbortSignal): Promise<void> => {
		await client.request("bring_to_front", {
			pid: frontmost.pid,
			...(frontmost.windowId !== undefined ? { window_id: frontmost.windowId } : {}),
		}, { signal });
	};
	const snapshot = async (options?: CuaDriverRequestOptions): Promise<ForegroundSnapshot> => {
		const frontmost = await getFrontmost(options?.signal).catch(() => undefined);
		const clipboard = await clipboardSnapshot(options?.signal).catch(() => undefined);
		return { frontmost, clipboard };
	};
	const restore = async (value: ForegroundSnapshot, options?: CuaDriverRequestOptions): Promise<void> => {
		const errors: string[] = [];
		if (value.clipboard) {
			try {
				await clipboardRestore(value.clipboard, options?.signal);
			} catch (error) {
				errors.push(`clipboardRestore failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (value.frontmost) {
			try {
				await restoreFrontmost(value.frontmost, options?.signal);
			} catch (error) {
				errors.push(`restoreFrontmost failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (errors.length > 0) throw new Error(errors.join("; "));
	};
	const runTool = createToolRunner({ client });
	const performAction = createActPerformer({ client, resolveLook, resolveWireRef, runTool });
	const queryMethods = createCuaDriverQueryMethods({
		client,
		getLook: (lookId) => looks.get(lookId),
		resolvePidWindow,
	});
	const withDeliveryMode = (request: PlatformActRequest, mode: "background" | "foreground"): PlatformActRequest => ({
		...request,
		params: { ...(request.params as Record<string, unknown>), delivery_mode: mode },
	}) as unknown as PlatformActRequest;
	const requestDelivery = async (request: PlatformActRequest, options?: CuaDriverRequestOptions): Promise<HelperActResult> => {
		const params = request.params as Record<string, unknown>;
		const deliveryMode = params.delivery_mode === "foreground" ? "foreground" : "background";
		return await performAction(withDeliveryMode(request, deliveryMode), options);
	};
	const deliver = async (request: PlatformActRequest, options?: CuaDriverRequestOptions): Promise<HelperActResult> => {
		if (request.policy === "foreground") {
			return await requestDelivery(withDeliveryMode(request, "foreground"), options);
		}
		const normalized = withDeliveryMode(request, "background");
		if (request.policy !== "default") {
			// ax_only / background / background_text never move focus or escalate.
			return await requestDelivery(normalized, options);
		}
		const delivered = await deliverWithTwoTierFallback(normalized, {
			act: (tiered) => requestDelivery(tiered, options),
			snapshot: () => snapshot(options),
			restore: (value) => restore(value, options),
		});
		return delivered.result;
	};

	return {
		...queryMethods,
		name: "macos",
		async shutdown(): Promise<void> {
			await client.close();
		},
		async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
			return parseApps(await client.request("list_apps", {}, { signal }));
		},
		async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
			const [windowsSc, appsSc] = await Promise.all([
				client.request<{ windows?: CuaWindow[] }>("list_windows", {
					...(Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {}),
				}, { signal }),
				client.request<{ apps?: CuaApp[] }>("list_apps", {}, { signal }).catch(() => undefined),
			]);
			const roots = parseRoots(windowsSc, parseApps(appsSc));
			const title = query.title?.trim().toLowerCase();
			if (!title) return roots;
			return roots.filter((root) => root.title.toLowerCase().includes(title) || (root.appName ?? "").toLowerCase().includes(title));
		},
		async getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult> {
			return await getFrontmost(signal);
		},
		async restoreFrontmost(frontmost: PlatformFrontmostResult, signal?: AbortSignal): Promise<void> {
			await restoreFrontmost(frontmost, signal);
		},
		async focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult> {
			const resolved = await resolvePidWindow(target, signal);
			if (resolved.pid === undefined) return { focused: false, reason: "missing_pid" };
			const result = await client.request<Record<string, unknown>>("bring_to_front", {
				pid: resolved.pid,
				...(resolved.windowId !== undefined ? { window_id: resolved.windowId } : {}),
			}, { signal });
			const alreadyFocused = result.already_frontmost === true || result.alreadyFocused === true;
			return { focused: result.focused === false || result.activated === false ? false : true, ...(alreadyFocused ? { alreadyFocused: true } : {}) };
		},
		async observe(request: PlatformObserveRequest, options?: CuaDriverRequestOptions): Promise<LookResponse> {
			const resolved = await resolvePidWindow(request.target, options?.signal);
			if (resolved.pid === undefined || resolved.windowId === undefined) {
				throw new CuaDriverRpcError("observe requires a pid and windowId (or a resolvable rootRef).", "invalid_target");
			}
			const includeImage = request.includeImage !== false;
			const args: Record<string, unknown> = {
				pid: resolved.pid,
				window_id: resolved.windowId,
				include_accessibility_tree: true,
				include_screenshot: includeImage,
				tree_format: "elements",
				...(request.maxDimension !== undefined ? { max_dimension: request.maxDimension } : {}),
				...(request.baseLookId && /^s[0-9a-f]{8}$/.test(request.baseLookId) ? { since: request.baseLookId } : {}),
			};
			const started = Date.now();
			const result = await client.callTool("get_window_state", args, options);
			const sc = isRecord(result.structuredContent) ? result.structuredContent : {};
			const snapshotId = toOptionalString(sc.snapshot_id);
			const lookId = snapshotId ?? `cua-${Date.now()}`;
			const bounds = isRecord(sc.window_bounds) ? sc.window_bounds : {};
			const rawLook: Record<string, unknown> = {
				lookId,
				capturedAt: Date.now() / 1000,
				window: {
					windowId: resolved.windowId,
					rootRef: `cua-window-${resolved.pid}-${resolved.windowId}`,
					kind: "window",
					framePoints: {
						x: toFiniteNumber(bounds.x, 0),
						y: toFiniteNumber(bounds.y, 0),
						w: Math.max(1, toFiniteNumber(bounds.width, 1)),
						h: Math.max(1, toFiniteNumber(bounds.height, 1)),
					},
					scaleFactor: Math.max(1, toFiniteNumber(sc.screenshot_scale, 1)),
					isModal: false,
					metadata: {
						appName: toOptionalString(sc.app_name),
						windowTitle: toOptionalString(sc.window_title),
						...(snapshotId ? { snapshotId } : {}),
						uiTreeRevision: sc.ui_tree_revision,
						elementCount: sc.element_count,
						totalElementCount: sc.total_element_count,
						truncated: sc.truncated === true,
						truncationReason: sc.truncation_reason,
						treeFormat: sc.tree_format,
						pid: resolved.pid,
					},
					role: "AXWindow",
					subrole: "AXStandardWindow",
				},
				image: imageFromResult(result, sc, includeImage),
				outline: buildRawOutlineNodes(sc),
				timings: { total: Date.now() - started, ax: toFiniteNumber(sc.timeout_ms, 0) },
				readText: { requested: request.readText, executed: false },
			};
			const look = parseLookResponse(rawLook);
			rememberLook(look, resolved.pid, resolved.windowId);
			return look;
		},
		async act(request: PlatformActRequest, options?: CuaDriverRequestOptions): Promise<HelperActResult> {
			return await deliver(request, options);
		},
		async actBatch(requests: PlatformActRequest[], options?: CuaDriverRequestOptions): Promise<HelperActResult> {
			const results: HelperActResult[] = [];
			for (const request of requests) results.push(await deliver(request, options));
			const failed = results.find((result) => result.outcome !== "worked");
			return failed ?? {
				outcome: "worked",
				performed: { transaction: true, actionCount: results.length },
				steps: results,
			};
		},
		async clipboardSnapshot(signal?: AbortSignal): Promise<PlatformClipboardSnapshot> {
			return await clipboardSnapshot(signal);
		},
		async clipboardRestore(platformSnapshot: PlatformClipboardSnapshot, signal?: AbortSignal): Promise<void> {
			await clipboardRestore(platformSnapshot, signal);
		},
		async launchApp(request, signal?: AbortSignal): Promise<PlatformAppLaunchResult> {
			const sc = await client.request<Record<string, unknown>>("launch_app", {
				...(request.bundleId ? { bundle_id: request.bundleId } : {}),
				...(request.name ? { name: request.name } : {}),
				...(request.urls && request.urls.length > 0 ? { urls: request.urls } : {}),
				...(request.createsNewApplicationInstance ? { creates_new_application_instance: true } : {}),
			}, { signal });
			const launchState = isRecord(sc.launch_state) ? sc.launch_state : {};
			const pid = Math.trunc(toFiniteNumber(sc.pid, NaN));
			return {
				launched: launchState.requested !== false,
				alreadyRunning: launchState.already_running === true,
				pending: launchState.window_ready === false,
				pid: Number.isFinite(pid) && pid > 0 ? pid : undefined,
				activated: sc.self_activation_suppressed === false,
			};
		},
	};
}
