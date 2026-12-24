// Discovery, selection, payload parsing and two-tier delivery helpers for the
// cua-driver macOS backend.
import { access, constants as fsConstants } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { CuaDriverToolError, type CuaDriverToolResult } from "./cua-driver-client.ts";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import type { LookResponse } from "../../outline.ts";
import type {
	ActOutcome,
	HelperActResult,
	PlatformActRequest,
	PlatformApp,
	PlatformClipboardSnapshot,
	PlatformFrontmostResult,
	PlatformRoot,
	PlatformRootKind,
} from "../types.ts";

export const CUA_DRIVER_ENV = "PI_COMPUTER_USE_BACKEND";
export const CUA_DRIVER_BINARY_ENV = "PI_COMPUTER_USE_CUA_DRIVER";
export const CUA_DRIVER_EMBEDDED_ENV = "PI_COMPUTER_USE_CUA_DRIVER_EMBEDDED";

const CUA_DRIVER_APP_CANDIDATES = [
	"/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
	path.join("Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
];

export type MacosBackendKind = "auto" | "cua-driver" | "helper";

export function requestedMacosBackend(env: NodeJS.ProcessEnv = process.env): MacosBackendKind {
	const value = (env[CUA_DRIVER_ENV] ?? "").trim().toLowerCase();
	if (value === "cua-driver" || value === "cua_driver" || value === "cuadriver") return "cua-driver";
	if (value === "helper") return "helper";
	return "auto";
}

export type ExecutableProbe = (candidate: string) => Promise<boolean>;

async function defaultExecutableProbe(candidate: string): Promise<boolean> {
	try {
		await access(candidate, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Locate the `cua-driver` binary via override, PATH, then standard app bundles. Read-only. */
export async function findCuaDriverBinary(
	env: NodeJS.ProcessEnv = process.env,
	isExecutable: ExecutableProbe = defaultExecutableProbe,
): Promise<string | undefined> {
	const override = env[CUA_DRIVER_BINARY_ENV]?.trim();
	if (override) {
		const resolved = path.resolve(override);
		return (await isExecutable(resolved)) ? resolved : undefined;
	}
	const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
	for (const dir of dirs) {
		const candidate = path.join(dir, "cua-driver");
		if (await isExecutable(candidate)) return candidate;
	}
	const home = env.HOME?.trim() || homedir();
	for (const candidate of CUA_DRIVER_APP_CANDIDATES) {
		const resolved = path.isAbsolute(candidate) ? candidate : path.join(home, candidate);
		if (await isExecutable(resolved)) return resolved;
	}
	return undefined;
}

export interface MacosBackendSelection {
	kind: "helper" | "cua-driver";
	binaryPath?: string;
	reason: "configured_helper" | "configured_cua_driver" | "auto_detected" | "auto_helper_fallback" | "cua_driver_missing";
}

/** Resolve which macOS backend this process should use. */
export async function selectMacosBackendKind(
	env: NodeJS.ProcessEnv = process.env,
	isExecutable: ExecutableProbe = defaultExecutableProbe,
): Promise<MacosBackendSelection> {
	const requested = requestedMacosBackend(env);
	if (requested === "helper") return { kind: "helper", reason: "configured_helper" };
	const binaryPath = await findCuaDriverBinary(env, isExecutable);
	if (requested === "cua-driver") {
		if (!binaryPath) {
			throw new Error(
				"PI_COMPUTER_USE_BACKEND=cua-driver was explicitly requested, but no cua-driver executable was found. Install CuaDriver.app or set PI_COMPUTER_USE_CUA_DRIVER/add cua-driver to PATH, or set PI_COMPUTER_USE_BACKEND=helper.",
			);
		}
		return { kind: "cua-driver", binaryPath, reason: "configured_cua_driver" };
	}
	if (binaryPath) return { kind: "cua-driver", binaryPath, reason: "auto_detected" };
	return { kind: "helper", reason: "auto_helper_fallback" };
}

export interface ForegroundSnapshot {
	frontmost?: PlatformFrontmostResult;
	clipboard?: PlatformClipboardSnapshot;
}

/**
 * Two-tier delivery decision.
 *
 * Only an explicit "background not delivered / foreground required" signal
 * escalates. A legitimate AX refusal or a failed user postcondition must never
 * silently move the user's cursor.
 */
export function backgroundNeedsForeground(result: HelperActResult | undefined, error: unknown): boolean {
	if (error) {
		const code = (error as { code?: unknown })?.code;
		const message = error instanceof Error ? error.message : String(error);
		return code === "foreground_required"
			|| code === "background_ineffective"
			|| code === "background_dropped"
			|| /foreground.required|background.*(dropped|ineffective|not delivered)|event.*not delivered/i.test(message);
	}
	if (!result) return false;
	const code = result.error?.code;
	if (code === "foreground_required" || code === "background_ineffective" || code === "background_dropped") return true;
	const evidence = result.evidence as Record<string, unknown> | undefined;
	return evidence?.backgroundDelivery === "dropped"
		|| evidence?.backgroundIneffective === true
		|| evidence?.foregroundRequired === true;
}

export interface TwoTierDeliveryDeps {
	act: (request: PlatformActRequest) => Promise<HelperActResult>;
	snapshot?: () => Promise<ForegroundSnapshot>;
	restore?: (snapshot: ForegroundSnapshot) => Promise<void>;
}

export interface TwoTierDeliveryResult {
	result: HelperActResult;
	escalatedToForeground: boolean;
	restored?: boolean;
	restoreError?: string;
}

export async function deliverWithTwoTierFallback(request: PlatformActRequest, deps: TwoTierDeliveryDeps): Promise<TwoTierDeliveryResult> {
	const tiered = (mode: "background" | "foreground", extra: Record<string, unknown> = {}): PlatformActRequest => ({
		...request,
		params: { ...(request.params as Record<string, unknown>), delivery_mode: mode, ...extra },
	} as unknown as PlatformActRequest);
	const canEscalate = request.policy === "default";
	let first: HelperActResult | undefined;
	let firstError: unknown;
	try {
		first = await deps.act(tiered("background"));
	} catch (error) {
		firstError = error;
	}
	if (!backgroundNeedsForeground(first, firstError) || !canEscalate) {
		if (firstError) throw firstError;
		return { result: first!, escalatedToForeground: false };
	}
	let snapshot: ForegroundSnapshot | undefined;
	try {
		snapshot = await deps.snapshot?.();
	} catch {
		snapshot = undefined;
	}
	let foreground: HelperActResult;
	try {
		foreground = await deps.act(tiered("foreground", { backgroundAttempt: firstError ? (firstError as Error).message : first?.outcome ?? "unknown" }));
	} catch (error) {
		if (snapshot && deps.restore) {
			try { await deps.restore(snapshot); } catch { /* best effort restore after failure */ }
		}
		throw error;
	}
	const merged: HelperActResult = {
		...foreground,
		performed: { ...foreground.performed, delivery: foreground.performed?.delivery ?? "hid" },
		evidence: { ...(foreground.evidence ?? {}), twoTier: { backgroundAttempt: firstError ? "error" : first?.outcome ?? "unknown", escalatedToForeground: true } },
	};
	let restored: boolean | undefined;
	let restoreError: string | undefined;
	if (snapshot && deps.restore) {
		try {
			await deps.restore(snapshot);
			restored = true;
		} catch (error) {
			restored = false;
			restoreError = error instanceof Error ? error.message : String(error);
		}
	}
	return { result: merged, escalatedToForeground: true, restored, restoreError };
}

// ---------------------------------------------------------------------------
// Real cua-driver payload shapes (snake_case) -> platform types (camelCase).
// ---------------------------------------------------------------------------

export interface CuaApp {
	name?: string;
	bundle_id?: string;
	pid?: number;
	running?: boolean;
	active?: boolean;
	launch_path?: string;
}

export interface CuaWindow {
	app_name?: string;
	title?: string;
	pid?: number;
	window_id?: number;
	layer?: number;
	z_index?: number | null;
	is_on_screen?: boolean;
	bounds?: { x?: number; y?: number; width?: number; height?: number };
	space_ids?: number[] | null;
	current_space_id?: number | null;
	on_current_space?: boolean | null;
}

interface CuaElement {
	element_index?: number;
	parent_index?: number;
	element_token?: string;
	role?: string;
	subrole?: string;
	title?: string;
	label?: string;
	value?: unknown;
	description?: string;
	help?: string;
	placeholder?: string;
	identifier?: string;
	frame?: { x?: number; y?: number; w?: number; h?: number };
	actions?: string[];
	enabled?: boolean;
	focused?: boolean;
	offscreen?: boolean;
	truncated?: boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function parseApps(sc: unknown): PlatformApp[] {
	const array = Array.isArray(sc) ? sc : (sc as any)?.apps;
	if (!Array.isArray(array)) return [];
	return (array as CuaApp[])
		.map((raw) => {
			const pid = Math.trunc(toFiniteNumber(raw?.pid, NaN));
			if (!Number.isFinite(pid) || pid <= 0) return undefined;
			return {
				appName: toOptionalString(raw?.name) ?? "Unknown App",
				bundleId: toOptionalString(raw?.bundle_id),
				pid,
				isFrontmost: raw?.active === true,
			} as PlatformApp;
		})
		.filter((item): item is PlatformApp => Boolean(item));
}

function windowKind(raw: CuaWindow): PlatformRootKind {
	return toFiniteNumber(raw?.layer, 0) === 8 ? "dialog" : "window";
}

export function parseRoots(sc: unknown, apps: PlatformApp[] = []): PlatformRoot[] {
	const windows = Array.isArray(sc) ? sc : (sc as any)?.windows;
	if (!Array.isArray(windows)) return [];
	const byPid = new Map(apps.map((app) => [app.pid, app]));
	return (windows as CuaWindow[])
		.filter((raw) => {
			const layer = toFiniteNumber(raw?.layer, 0);
			return layer === 0 || layer === 8;
		})
		.map((raw) => {
			const pid = Number.isFinite(raw?.pid) ? Math.trunc(raw.pid!) : undefined;
			const app = pid !== undefined ? byPid.get(pid) : undefined;
			const bounds = raw?.bounds ?? {};
			const layer = toFiniteNumber(raw?.layer, 0);
			const isOnscreen = raw?.is_on_screen === true;
			const isFocused = app?.isFrontmost === true && layer === 0 && isOnscreen;
			const windowId = Number.isFinite(raw?.window_id) ? Math.trunc(raw.window_id!) : undefined;
			const rootRef = pid !== undefined && windowId !== undefined ? `cua-window-${pid}-${windowId}` : undefined;
			return {
				kind: windowKind(raw),
				rootRef,
				windowRef: rootRef,
				windowId,
				pid,
				appName: toOptionalString(raw?.app_name) ?? app?.appName,
				bundleId: app?.bundleId,
				title: toOptionalString(raw?.title) ?? "",
				role: layer === 8 ? "AXDialog" : "AXWindow",
				framePoints: {
					x: toFiniteNumber(bounds.x, 0),
					y: toFiniteNumber(bounds.y, 0),
					w: Math.max(1, toFiniteNumber(bounds.width, 1)),
					h: Math.max(1, toFiniteNumber(bounds.height, 1)),
				},
				scaleFactor: 1,
				zOrder: Math.trunc(toFiniteNumber(raw?.z_index, 0)),
				isMinimized: false,
				isOnscreen,
				isMain: isFocused,
				isFocused,
				isModal: layer === 8,
				metadata: {
					cuaWindowId: windowId,
					layer,
					spaceIds: raw?.space_ids ?? undefined,
					currentSpaceId: raw?.current_space_id ?? undefined,
					onCurrentSpace: raw?.on_current_space ?? undefined,
					...(app ? { appFrontmost: app.isFrontmost === true } : {}),
				},
			} satisfies PlatformRoot;
		});
}

const TEXT_INPUT_ROLES = new Set(["AXTextField", "AXTextArea", "AXSecureTextField", "AXSearchField", "AXComboBox"]);
const PRESSABLE_ROLES = new Set(["AXButton", "AXLink", "AXMenuItem", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTab"]);
const PRESS_ACTIONS = new Set(["AXPress", "AXOpen", "AXConfirm", "AXPick", "AXCancel"]);

export function buildRawOutlineNodes(sc: Record<string, unknown>): Record<string, unknown> {
	const elements = Array.isArray(sc.elements) ? (sc.elements as CuaElement[]) : [];
	const roots: Record<string, unknown>[] = [];
	const byIndex = new Map<number, Record<string, unknown>>();
	let syntheticCounter = 0;
	for (const el of elements) {
		const role = toOptionalString(el?.role) ?? "";
		const subrole = toOptionalString(el?.subrole) ?? "";
		const actions = Array.isArray(el?.actions) ? el.actions.filter((action): action is string => typeof action === "string") : [];
		const frame = el?.frame ?? {};
		const isTextInput = TEXT_INPUT_ROLES.has(role);
		const canPress = actions.some((action) => PRESS_ACTIONS.has(action)) || PRESSABLE_ROLES.has(role);
		const canSetValue = isTextInput || role === "AXSlider" || role === "AXComboBox" || role === "AXIncrementor" || role === "AXColorWell";
		const index = Number.isFinite(el?.element_index) ? Math.trunc(el!.element_index!) : syntheticCounter++;
		const node: Record<string, unknown> = {
			ref: toOptionalString(el?.element_token),
			role,
			subrole,
			identifier: toOptionalString(el?.identifier) ?? "",
			title: toOptionalString(el?.title) ?? toOptionalString(el?.label) ?? "",
			description: toOptionalString(el?.description) ?? toOptionalString(el?.help) ?? toOptionalString(el?.placeholder) ?? "",
			value: el?.value === undefined || el?.value === null ? "" : String(el.value),
			actions,
			canPress,
			canFocus: el?.enabled !== false && (canPress || isTextInput || canSetValue),
			canSetValue,
			canScroll: actions.includes("AXScrollToVisible") || role === "AXScrollArea",
			canIncrement: actions.includes("AXIncrement"),
			canDecrement: actions.includes("AXDecrement"),
			isTextInput,
			secure: subrole === "AXSecureTextField" || role === "AXSecureTextField",
			rect: {
				x: toFiniteNumber(frame.x, 0),
				y: toFiniteNumber(frame.y, 0),
				w: Math.max(0, toFiniteNumber(frame.w, 0)),
				h: Math.max(0, toFiniteNumber(frame.h, 0)),
			},
			focused: el?.focused === true,
			offscreen: el?.offscreen === true,
			pictureOnly: false,
			truncated: el?.truncated === true,
			text: [],
			children: [] as Record<string, unknown>[],
		};
		byIndex.set(index, node);
		const parentIndex = Number.isFinite(el?.parent_index) ? Math.trunc(el!.parent_index!) : undefined;
		const parent = parentIndex !== undefined ? byIndex.get(parentIndex) : undefined;
		if (parent) (parent.children as Record<string, unknown>[]).push(node);
		else roots.push(node);
	}
	const bounds = isRecord(sc.window_bounds) ? sc.window_bounds : {};
	const rootRect = {
		x: toFiniteNumber(bounds.x, 0),
		y: toFiniteNumber(bounds.y, 0),
		w: Math.max(0, toFiniteNumber(bounds.width, 0)),
		h: Math.max(0, toFiniteNumber(bounds.height, 0)),
	};
	if (roots.length === 0) {
		return { ref: undefined, role: "AXWindow", title: toOptionalString(sc.window_title) ?? "", rect: rootRect, children: [] };
	}
	if (roots.length === 1) return roots[0];
	return { ref: undefined, role: "AXWindow", title: toOptionalString(sc.window_title) ?? "", rect: rootRect, children: roots };
}

export function imageFromResult(result: CuaDriverToolResult, sc: Record<string, unknown>, includeImage: boolean): Record<string, unknown> | undefined {
	if (!includeImage) return undefined;
	const block = Array.isArray(result.content)
		? result.content.find((item) => item?.type === "image" && typeof item.data === "string" && item.data.length > 0)
		: undefined;
	if (!block?.data) return undefined;
	return {
		jpegBase64: block.data,
		mimeType: block.mimeType === "image/png" ? "image/png" : "image/jpeg",
		width: Math.max(1, Math.trunc(toFiniteNumber(sc.screenshot_width, 1))),
		height: Math.max(1, Math.trunc(toFiniteNumber(sc.screenshot_height, 1))),
	};
}

export function parseWindowIdFromRootRef(rootRef: string | undefined): number | undefined {
	if (!rootRef) return undefined;
	const match = /(?:cua-window-\d+-)?(\d+)$/.exec(rootRef);
	if (!match) return undefined;
	const value = Number(match[1]);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parsePidFromRootRef(rootRef: string | undefined): number | undefined {
	if (!rootRef) return undefined;
	const match = /^cua-window-(\d+)-\d+$/.exec(rootRef);
	if (!match) return undefined;
	const value = Number(match[1]);
	return Number.isFinite(value) && value > 0 ? value : undefined;
}

const KEY_MAP: Record<string, string> = {
	return: "return", enter: "return", tab: "tab", escape: "escape", esc: "escape",
	space: "space", spacebar: "space", " ": "space", backspace: "delete", delete: "delete",
	arrowup: "up", up: "up", arrowdown: "down", down: "down", arrowleft: "left", left: "left",
	arrowright: "right", right: "right", home: "home", end: "end",
	pageup: "pageup", page_up: "pageup", pagedown: "pagedown", page_down: "pagedown",
	cmd: "cmd", command: "cmd", meta: "cmd", super: "cmd",
	ctrl: "ctrl", control: "ctrl", alt: "option", option: "option", shift: "shift", fn: "fn",
};

export function mapKey(raw: string): string {
	const key = raw.trim();
	const lower = key.toLowerCase();
	return KEY_MAP[lower] ?? lower;
}

export function normalizeDeliveryMode(request: PlatformActRequest): "background" | "foreground" {
	const params = request.params as Record<string, unknown>;
	if (params.delivery_mode === "foreground") return "foreground";
	if (params.delivery_mode === "background") return "background";
	return request.policy === "foreground" ? "foreground" : "background";
}

function actOutcomeFrom(effect: string | undefined): ActOutcome {
	if (effect === "confirmed") return "worked";
	if (effect === "unverifiable" || effect === "unknown") return "unknown";
	if (effect === "refused" || effect === "failed" || effect === "not_applied" || effect === "dropped") return "didnt";
	return "unknown";
}

export function normalizeActResult(tool: string, result: CuaDriverToolResult): HelperActResult {
	const sc = isRecord(result.structuredContent) ? result.structuredContent : {};
	const effect = typeof sc.effect === "string" ? sc.effect : undefined;
	const route = typeof sc.route === "string" ? sc.route : undefined;
	const delivery = isRecord(sc.delivery) ? sc.delivery : undefined;
	const deliveryMode = typeof delivery?.mode === "string" ? delivery.mode : undefined;
	const summary = typeof sc.summary === "string" ? sc.summary : undefined;
	const outcome = actOutcomeFrom(effect);
	const evidence: Record<string, unknown> = {
		cuaTool: tool,
		cuaEffect: effect ?? "unknown",
		...(route ? { cuaRoute: route } : {}),
		...(deliveryMode ? { cuaDelivery: deliveryMode } : {}),
		...(typeof sc.committed === "string" ? { committed: sc.committed } : {}),
		...(summary ? { summary } : {}),
	};
	return {
		outcome,
		performed: {
			delivery: route === "accessibility" ? "ax" : "hid",
			...(route === "accessibility" ? { deltaSource: "cua-accessibility" } : {}),
		},
		evidence,
	};
}

export function toolErrorResult(error: CuaDriverToolError): HelperActResult {
	return {
		outcome: "didnt",
		error: { code: error.code, message: error.message },
		evidence: { cuaCode: error.code, cuaStructured: error.structuredContent },
	};
}

export function staleRefResult(ref: string, lookId: string): HelperActResult {
	return {
		outcome: "didnt",
		error: { code: "stale_ref", message: `Ref '${ref}' is not present in look '${lookId}'. Observe again before acting.` },
	};
}

export function unsupportedActResult(action: string): HelperActResult {
	return {
		outcome: "unknown",
		error: { code: "unsupported_action", message: `The cua-driver macOS backend has no mapping for action '${action}'.` },
	};
}

export interface LookMeta {
	pid?: number;
	windowId?: number;
	outline: NonNullable<LookResponse["parsedOutline"]>;
}

export { toBoolean, toFiniteNumber, toOptionalString };
