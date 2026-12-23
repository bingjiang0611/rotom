/**
 * Pluggable macOS backend adapter for an embedded `cua-driver` server.
 *
 * The existing Swift helper stays the default and the only backend with live
 * L1/L2 evidence on this host. `cua-driver` is an optional, host-detected
 * alternative selected by `PI_COMPUTER_USE_BACKEND=auto|cua-driver|helper`:
 *
 *   - `helper` (default fallback when the binary is absent) keeps the Swift helper.
 *   - `cua-driver` requires the binary and fails loudly if it is missing.
 *   - `auto` probes PATH/override and falls back to the helper when absent, so
 *     machines without `cua-driver` behave exactly as before.
 *
 * Wire protocol: newline-delimited JSON over stdio against
 * `cua-driver serve --embedded --no-permissions-gate --no-overlay`.
 * Requests are `{ id, method, params }`; responses are `{ id, result }` or
 * `{ id, error: { code?, message } }`.
 *
 * Delivery is two-tier: background first, then one transient foreground fallback
 * with frontmost-app and clipboard snapshot/restore when a non-AX Electron window
 * drops background input. Nothing here claims live macOS verification; the
 * lifecycle, discovery, fallback and restore behavior is covered by L1 tests.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { access, constants as fsConstants } from "node:fs/promises";
import path from "node:path";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import { parseLookResponse, type LookResponse } from "../../outline.ts";
import type {
	ComputerUsePlatformBackend,
	HelperActResult,
	PlatformActRequest,
	PlatformApp,
	PlatformClipboardSnapshot,
	PlatformFrontmostResult,
	PlatformObserveRequest,
	PlatformRoot,
	PlatformRootQuery,
} from "../types.ts";

export const CUA_DRIVER_ENV = "PI_COMPUTER_USE_BACKEND";
export const CUA_DRIVER_BINARY_ENV = "PI_COMPUTER_USE_CUA_DRIVER";
export const CUA_DRIVER_SERVE_ARGS = ["serve", "--embedded", "--no-permissions-gate", "--no-overlay"] as const;

export type MacosBackendKind = "auto" | "cua-driver" | "helper";

export function requestedMacosBackend(env: NodeJS.ProcessEnv = process.env): MacosBackendKind {
	const value = (env[CUA_DRIVER_ENV] ?? "auto").trim().toLowerCase();
	if (value === "cua-driver" || value === "cua_driver" || value === "cuadriver") return "cua-driver";
	if (value === "helper" || value === "swift") return "helper";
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

/** Locate the `cua-driver` binary via explicit override or PATH. Read-only. */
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
	return undefined;
}

export interface MacosBackendSelection {
	kind: "helper" | "cua-driver";
	binaryPath?: string;
	reason: "configured_helper" | "configured_cua_driver" | "auto_detected" | "auto_helper_fallback" | "cua_driver_missing";
}

/**
 * Resolve which macOS backend this process should use.
 *
 * `cua-driver` configured but missing is a clear error from the selector's
 * caller; `auto` falls back to the helper without breaking machines that do not
 * have the binary installed.
 */
export async function selectMacosBackendKind(
	env: NodeJS.ProcessEnv = process.env,
	isExecutable: ExecutableProbe = defaultExecutableProbe,
): Promise<MacosBackendSelection> {
	const requested = requestedMacosBackend(env);
	if (requested === "helper") return { kind: "helper", reason: "configured_helper" };
	const binaryPath = await findCuaDriverBinary(env, isExecutable);
	if (requested === "cua-driver") {
		if (!binaryPath) return { kind: "helper", reason: "cua_driver_missing" };
		return { kind: "cua-driver", binaryPath, reason: "configured_cua_driver" };
	}
	if (binaryPath) return { kind: "cua-driver", binaryPath, reason: "auto_detected" };
	return { kind: "helper", reason: "auto_helper_fallback" };
}

/** Minimal child-process surface needed for the embedded RPC client. */
export interface CuaDriverChildLike {
	stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown; setEncoding?(encoding: BufferEncoding): unknown } | null;
	stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
	stdin: { write(chunk: string): unknown; end?(): unknown } | null;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	kill(signal?: NodeJS.Signals | number): unknown;
}

export interface CuaDriverClientOptions {
	binaryPath: string;
	spawnImpl?: (command: string, args: readonly string[], options: { stdio: ["pipe", "pipe", "pipe"] }) => CuaDriverChildLike;
	requestTimeoutMs?: number;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class CuaDriverRpcError extends Error {
	readonly code?: string;
	constructor(message: string, code?: string) {
		super(message);
		this.name = "CuaDriverRpcError";
		this.code = code;
	}
}

/** Embedded `cua-driver serve` client with bounded request timeouts. */
export class CuaDriverEmbeddedClient {
	private readonly binaryPath: string;
	private readonly spawnImpl: (command: string, args: readonly string[], options: { stdio: ["pipe", "pipe", "pipe"] }) => CuaDriverChildLike;
	private readonly requestTimeoutMs: number;
	private child: CuaDriverChildLike | undefined;
	private nextId = 1;
	private buffer = "";
	private readonly pending = new Map<number, PendingRequest>();
	private closed = false;
	private exitError: Error | undefined;

	constructor(options: CuaDriverClientOptions) {
		this.binaryPath = options.binaryPath;
		this.spawnImpl = options.spawnImpl ?? ((command, args, options) => spawn(command, [...args], options) as unknown as CuaDriverChildLike);
		this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
	}

	get pid(): number | undefined {
		const pid = (this.child as unknown as { pid?: unknown })?.pid;
		return typeof pid === "number" ? pid : undefined;
	}

	get running(): boolean {
		return Boolean(this.child) && !this.closed;
	}

	async start(): Promise<void> {
		if (this.child) return;
		this.closed = false;
		this.exitError = undefined;
		const child = this.spawnImpl(this.binaryPath, CUA_DRIVER_SERVE_ARGS, { stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;
		child.stdout?.setEncoding?.("utf8");
		child.stdout?.on("data", (chunk) => this.onData(String(chunk)));
		child.stderr?.on("data", () => undefined);
		child.on("error", (error) => this.failAll(error));
		child.on("exit", (code, signal) => {
			const error = new Error(`cua-driver embedded server exited (${code ?? signal ?? "unknown"})`);
			this.exitError = error;
			this.child = undefined;
			this.failAll(error);
		});
	}

	async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		if (!this.child || this.closed) throw new CuaDriverRpcError("cua-driver embedded server is not running");
		if (this.exitError) throw this.exitError;
		const id = this.nextId++;
		const line = `${JSON.stringify({ id, method, params })}\n`;
		return await new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new CuaDriverRpcError(`cua-driver request '${method}' timed out after ${this.requestTimeoutMs}ms`, "timeout"));
			}, this.requestTimeoutMs);
			this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
			try {
				this.child?.stdin?.write(line);
			} catch (error) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	async close(): Promise<void> {
		if (this.closed && !this.child) return;
		this.closed = true;
		const child = this.child;
		this.child = undefined;
		this.failAll(new CuaDriverRpcError("cua-driver embedded server closed", "closed"));
		try {
			child?.stdin?.end?.();
		} catch {
			// already closed
		}
		try {
			child?.kill("SIGTERM");
		} catch {
			// already gone
		}
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline < 0) break;
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (!line) continue;
			this.onLine(line);
		}
	}

	private onLine(line: string): void {
		let message: any;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (typeof message?.id !== "number") return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.error) {
			pending.reject(new CuaDriverRpcError(String(message.error.message ?? "cua-driver error"), typeof message.error.code === "string" ? message.error.code : "rpc_error"));
		} else {
			pending.resolve(message.result);
		}
	}

	private failAll(error: Error): void {
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}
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
			|| /foreground.required|background.*(dropped|ineffective|not delivered)|event.*not delivered/i.test(message);
	}
	if (!result) return false;
	const code = result.error?.code;
	if (code === "foreground_required" || code === "background_ineffective") return true;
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
	const canEscalate = request.policy !== "foreground";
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

function parseApps(result: unknown): PlatformApp[] {
	const array = Array.isArray(result) ? result : (result as any)?.apps;
	if (!Array.isArray(array)) return [];
	return array.map((raw: any) => {
		const pid = Math.trunc(toFiniteNumber(raw?.pid, NaN));
		if (!Number.isFinite(pid) || pid <= 0) return undefined;
		return {
			appName: toOptionalString(raw?.appName) ?? "Unknown App",
			bundleId: toOptionalString(raw?.bundleId),
			pid,
			isFrontmost: toBoolean(raw?.isFrontmost),
		} as PlatformApp;
	}).filter((item): item is PlatformApp => Boolean(item));
}

function parseRoots(result: unknown): PlatformRoot[] {
	const array = Array.isArray(result) ? result : (result as any)?.roots;
	if (!Array.isArray(array)) return [];
	return array.map((raw: any) => ({
		kind: ["window", "menu", "sheet", "popover", "dialog"].includes(raw?.kind) ? raw.kind : "window",
		rootRef: toOptionalString(raw?.rootRef ?? raw?.windowRef),
		windowRef: toOptionalString(raw?.windowRef ?? raw?.rootRef),
		windowId: Number.isFinite(raw?.windowId) ? Math.trunc(raw.windowId) : undefined,
		pid: Number.isFinite(raw?.pid) ? Math.trunc(raw.pid) : undefined,
		appName: toOptionalString(raw?.appName),
		bundleId: toOptionalString(raw?.bundleId),
		title: toOptionalString(raw?.title) ?? "",
		role: toOptionalString(raw?.role),
		subrole: toOptionalString(raw?.subrole),
		framePoints: {
			x: toFiniteNumber(raw?.framePoints?.x, 0),
			y: toFiniteNumber(raw?.framePoints?.y, 0),
			w: Math.max(1, toFiniteNumber(raw?.framePoints?.w, 1)),
			h: Math.max(1, toFiniteNumber(raw?.framePoints?.h, 1)),
		},
		scaleFactor: Math.max(1, toFiniteNumber(raw?.scaleFactor, 1)),
		zOrder: Math.trunc(toFiniteNumber(raw?.zOrder, 0)),
		isMinimized: toBoolean(raw?.isMinimized),
		isOnscreen: toBoolean(raw?.isOnscreen),
		isMain: toBoolean(raw?.isMain),
		isFocused: toBoolean(raw?.isFocused),
		isModal: toBoolean(raw?.isModal),
		metadata: typeof raw?.metadata === "object" && raw.metadata !== null ? raw.metadata : {},
	}));
}

/** Optional high-level backend surface implemented over a running RPC client. */
export interface CuaDriverBackend {
	readonly name: "macos";
	shutdown(): Promise<void>;
	listApps(signal?: AbortSignal): Promise<PlatformApp[]>;
	listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]>;
	getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult>;
	observe(request: PlatformObserveRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse>;
	act(request: PlatformActRequest, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult>;
	actBatch(requests: PlatformActRequest[], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult>;
}

export function createCuaDriverBackend(client: CuaDriverEmbeddedClient): CuaDriverBackend {
	const requestDelivery = async (request: PlatformActRequest): Promise<HelperActResult> =>
		await client.request<HelperActResult>("act", { ...request, delivery_mode: "background" });
	const snapshot = async (): Promise<ForegroundSnapshot> => {
		const frontmost = await client.request<PlatformFrontmostResult>("getFrontmost", {}).catch(() => undefined);
		const clipboard = await client.request<PlatformClipboardSnapshot>("clipboardSnapshot", {}).catch(() => undefined);
		return { frontmost, clipboard };
	};
	const restore = async (value: ForegroundSnapshot): Promise<void> => {
		if (value.clipboard) await client.request("clipboardRestore", { items: value.clipboard.items });
		if (value.frontmost) {
			await client.request("restoreFrontmost", {
				pid: value.frontmost.pid,
				...(value.frontmost.bundleId ? { bundleId: value.frontmost.bundleId } : {}),
			});
		}
	};
	const deliver = async (request: PlatformActRequest): Promise<HelperActResult> => {
		if (request.policy === "foreground") {
			return await client.request<HelperActResult>("act", { ...request, delivery_mode: "foreground" });
		}
		const delivered = await deliverWithTwoTierFallback(request, { act: requestDelivery, snapshot, restore });
		return delivered.result;
	};
	return {
		name: "macos",
		async shutdown(): Promise<void> {
			await client.close();
		},
		async listApps(_signal?: AbortSignal): Promise<PlatformApp[]> {
			return parseApps(await client.request("listApps", {}));
		},
		async listRoots(query: PlatformRootQuery, _signal?: AbortSignal): Promise<PlatformRoot[]> {
			return parseRoots(await client.request("listRoots", {
				...(Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {}),
				...(query.title?.trim() ? { title: query.title.trim() } : {}),
			}));
		},
		async getFrontmost(_signal?: AbortSignal): Promise<PlatformFrontmostResult> {
			const result = await client.request<any>("getFrontmost", {});
			const pid = Math.trunc(toFiniteNumber(result?.pid, NaN));
			if (!Number.isFinite(pid) || pid <= 0) throw new Error("No frontmost app was available for screenshot targeting.");
			return {
				appName: toOptionalString(result?.appName) ?? "Unknown App",
				bundleId: toOptionalString(result?.bundleId),
				pid,
				windowTitle: toOptionalString(result?.windowTitle),
				windowId: Number.isFinite(result?.windowId) ? Math.trunc(result.windowId) : undefined,
			};
		},
		async observe(request: PlatformObserveRequest, _options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<LookResponse> {
			const includeImage = request.includeImage !== false;
			return parseLookResponse(await client.request("look", {
				baseLookId: request.baseLookId,
				windowId: request.target.windowId,
				windowRef: request.target.rootRef,
				maxDimension: request.maxDimension,
				readText: request.readText,
				scopeRef: request.scopeRef,
				includeImage,
			}));
		},
		async act(request: PlatformActRequest, _options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
			return await deliver(request);
		},
		async actBatch(requests: PlatformActRequest[], _options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<HelperActResult> {
			const results: HelperActResult[] = [];
			for (const request of requests) results.push(await deliver(request));
			const failed = results.find((result) => result.outcome !== "worked");
			return failed ?? {
				outcome: "worked",
				performed: { transaction: true, actionCount: results.length },
				steps: results,
			};
		},
	};
}
