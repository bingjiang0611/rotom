// Embedded cua-driver JSON-lines RPC transport and child-process lifecycle.
import { spawn } from "node:child_process";

export const CUA_DRIVER_SERVE_ARGS = ["serve", "--embedded", "--no-permissions-gate", "--no-overlay"] as const;

/** Minimal child-process surface needed for the embedded RPC client. */
export interface CuaDriverChildLike {
	pid?: number;
	stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown; setEncoding?(encoding: BufferEncoding): unknown } | null;
	stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
	stdin: { write(chunk: string): unknown; end?(): unknown } | null;
	on(event: string, listener: (...args: any[]) => void): unknown;
	once?(event: string, listener: (...args: any[]) => void): unknown;
	removeListener?(event: string, listener: (...args: any[]) => void): unknown;
	kill(signal?: NodeJS.Signals | number): unknown;
}

export interface CuaDriverClientOptions {
	binaryPath: string;
	spawnImpl?: (command: string, args: readonly string[], options: { stdio: ["pipe", "pipe", "pipe"] }) => CuaDriverChildLike;
	requestTimeoutMs?: number;
	/** Called when the child exits or fails so the platform can drop its cached backend. */
	onFatal?: () => void;
	/** Grace period between SIGTERM and SIGKILL during close. */
	killGraceMs?: number;
}

export interface CuaDriverRequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	cleanup: () => void;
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
	private readonly onFatal?: () => void;
	private readonly killGraceMs: number;
	private child: CuaDriverChildLike | undefined;
	private nextId = 1;
	private buffer = "";
	private readonly pending = new Map<number, PendingRequest>();
	private closed = false;
	private exitError: Error | undefined;
	private removeProcessExitHook: (() => void) | undefined;
	private exitWaiters: Array<() => void> = [];

	constructor(options: CuaDriverClientOptions) {
		this.binaryPath = options.binaryPath;
		this.spawnImpl = options.spawnImpl ?? ((command, args, options) => spawn(command, [...args], options) as unknown as CuaDriverChildLike);
		this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
		this.onFatal = options.onFatal;
		this.killGraceMs = options.killGraceMs ?? 1_000;
	}

	get pid(): number | undefined {
		const pid = this.child?.pid;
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
		child.on("error", (error: Error) => {
			this.child = undefined;
			this.exitError = error;
			this.failAll(error);
			this.cleanupExitHook();
			this.resolveExitWaiters();
			if (!this.closed) this.notifyFatal();
		});
		child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
			const error = new Error(`cua-driver embedded server exited (${code ?? signal ?? "unknown"})`);
			if (this.child === child) {
				this.exitError = error;
				this.child = undefined;
				this.failAll(error);
			}
			this.cleanupExitHook();
			this.resolveExitWaiters();
			if (!this.closed) this.notifyFatal();
		});

		await new Promise<void>((resolve, reject) => {
			let done = false;
			const cleanup = () => {
				if (typeof child.removeListener === "function") {
					child.removeListener("spawn", onSpawn);
					child.removeListener("error", onError);
					child.removeListener("exit", onExit);
				}
			};
			const finish = (error?: Error) => {
				if (done) return;
				done = true;
				cleanup();
				if (error) reject(error);
				else resolve();
			};
			const onSpawn = () => finish();
			const onError = (error: Error) => finish(error);
			const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
				finish(new Error(`cua-driver embedded server exited during startup (${code ?? signal ?? "unknown"})`));
			if (typeof child.once === "function") {
				child.once("spawn", onSpawn);
				child.once("error", onError);
				child.once("exit", onExit);
			} else {
				finish();
			}
		}).catch((error) => {
			this.child = undefined;
			this.closed = true;
			const fatal = error instanceof Error ? error : new Error(String(error));
			this.exitError = fatal;
			this.failAll(fatal);
			this.cleanupExitHook();
			this.notifyFatal();
			throw fatal;
		});
		this.registerProcessExitCleanup(child);
	}

	async request<T = unknown>(method: string, params: Record<string, unknown> = {}, options: CuaDriverRequestOptions = {}): Promise<T> {
		if (options.signal?.aborted) throw new Error("Operation aborted.");
		if (!this.child || this.closed) throw new CuaDriverRpcError("cua-driver embedded server is not running");
		if (this.exitError) throw this.exitError;
		const id = this.nextId++;
		const line = `${JSON.stringify({ id, method, params })}\n`;
		const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
		return await new Promise<T>((resolve, reject) => {
			let settled = false;
			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanup();
				this.pending.delete(id);
				reject(new Error("Operation aborted."));
			};
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				this.pending.delete(id);
				reject(new CuaDriverRpcError(`cua-driver request '${method}' timed out after ${timeoutMs}ms`, "timeout"));
			}, timeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				resolve: (value) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(value as T);
				},
				reject: (error) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(error);
				},
				cleanup,
			});
			try {
				this.child?.stdin?.write(line);
			} catch (error) {
				if (settled) return;
				settled = true;
				cleanup();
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
		this.cleanupExitHook();
		this.failAll(new CuaDriverRpcError("cua-driver embedded server closed", "closed"));
		if (!child) {
			this.resolveExitWaiters();
			return;
		}
		const exited = new Promise<void>((resolve) => {
			this.exitWaiters.push(resolve);
		});
		try {
			child.stdin?.end?.();
		} catch {
			// already closed
		}
		try {
			child.kill("SIGTERM");
		} catch {
			// already gone
		}
		let escalation: ReturnType<typeof setTimeout> | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			escalation = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// already gone
				}
			}, this.killGraceMs);
			escalation.unref?.();
			await Promise.race([
				exited,
				new Promise<void>((resolve) => {
					timeout = setTimeout(resolve, this.killGraceMs + 100);
					timeout.unref?.();
				}),
			]);
		} finally {
			if (escalation) clearTimeout(escalation);
			if (timeout) clearTimeout(timeout);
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
		if (message.error) {
			pending.reject(new CuaDriverRpcError(String(message.error.message ?? "cua-driver error"), typeof message.error.code === "string" ? message.error.code : "rpc_error"));
		} else {
			pending.resolve(message.result);
		}
	}

	private failAll(error: Error): void {
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
	}

	private registerProcessExitCleanup(child: CuaDriverChildLike): void {
		const hook = () => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Process is already gone.
			}
		};
		process.once("exit", hook);
		this.removeProcessExitHook = () => {
			try {
				process.removeListener("exit", hook);
			} catch {
				// ignore
			}
		};
	}

	private cleanupExitHook(): void {
		this.removeProcessExitHook?.();
		this.removeProcessExitHook = undefined;
	}

	private resolveExitWaiters(): void {
		for (const resolve of this.exitWaiters) resolve();
		this.exitWaiters = [];
	}

	private notifyFatal(): void {
		try {
			this.onFatal?.();
		} catch {
			// Listener errors must not mask the child failure.
		}
	}
}
