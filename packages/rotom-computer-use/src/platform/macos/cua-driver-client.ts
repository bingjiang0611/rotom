// Unix-socket NDJSON transport and private daemon lifecycle for cua-driver.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

/** Standalone serve base flags; the private `--socket` is appended per client. */
export const CUA_DRIVER_SERVE_BASE_ARGS = ["serve", "--no-overlay", "--no-permissions-gate"] as const;

export function cuaDriverServeArgs(socketPath: string, embedded = false): string[] {
	return embedded
		? ["serve", "--embedded", "--no-overlay", "--no-permissions-gate", "--socket", socketPath]
		: [...CUA_DRIVER_SERVE_BASE_ARGS, "--socket", socketPath];
}

export interface CuaDriverSpawnOptions {
	stdio: ["ignore", "ignore", "pipe"];
	env: NodeJS.ProcessEnv;
}

/** Minimal child-process surface needed for the private daemon lifecycle. */
export interface CuaDriverChildLike {
	pid?: number;
	stderr?: {
		on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
		removeListener?(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	} | null;
	on(event: string, listener: (...args: any[]) => void): unknown;
	once?(event: string, listener: (...args: any[]) => void): unknown;
	removeListener?(event: string, listener: (...args: any[]) => void): unknown;
	kill(signal?: NodeJS.Signals | number): unknown;
}

export interface CuaDriverClientOptions {
	binaryPath: string;
	/** Explicit private socket path. Defaults to a per-instance temp path. */
	socketPath?: string;
	/** Launch `serve --embedded` with CUA_DRIVER_EMBEDDED=1 instead of standalone. */
	embedded?: boolean;
	spawnImpl?: (command: string, args: readonly string[], options: CuaDriverSpawnOptions) => CuaDriverChildLike;
	requestTimeoutMs?: number;
	startTimeoutMs?: number;
	/** Called when the child exits or fails so the platform can drop its cached backend. */
	onFatal?: () => void;
	/** Grace period between SIGTERM and SIGKILL during close. */
	killGraceMs?: number;
}

export interface CuaDriverRequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface CuaDriverContentBlock {
	type?: string;
	text?: string;
	data?: string;
	mimeType?: string;
}

/** Raw tool result envelope as returned by the cua-driver daemon. */
export interface CuaDriverToolResult {
	content?: CuaDriverContentBlock[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
	[key: string]: unknown;
}

export class CuaDriverRpcError extends Error {
	readonly code?: string;
	constructor(message: string, code?: string) {
		super(message);
		this.name = "CuaDriverRpcError";
		this.code = code;
	}
}

export class CuaDriverToolError extends CuaDriverRpcError {
	readonly structuredContent: Record<string, unknown>;
	constructor(message: string, code: string, structuredContent: Record<string, unknown> = {}) {
		super(message, code);
		this.name = "CuaDriverToolError";
		this.structuredContent = structuredContent;
	}
}

function defaultSocketPath(): string {
	return path.join(tmpdir(), `rotom-cua-driver-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
}

/** Private daemon client speaking `cua-driver` NDJSON over a Unix domain socket. */
export class CuaDriverClient {
	private readonly binaryPath: string;
	private readonly configuredSocketPath?: string;
	private readonly embedded: boolean;
	private readonly spawnImpl: (command: string, args: readonly string[], options: CuaDriverSpawnOptions) => CuaDriverChildLike;
	private readonly requestTimeoutMs: number;
	private readonly startTimeoutMs: number;
	private readonly onFatal?: () => void;
	private readonly killGraceMs: number;
	private child: CuaDriverChildLike | undefined;
	private socketPath: string | undefined;
	private closed = false;
	private exitError: Error | undefined;
	private queue: Promise<void> = Promise.resolve();
	private readonly activeSockets = new Set<net.Socket>();
	private removeProcessExitHook: (() => void) | undefined;
	private exitSignal: Promise<void> | undefined;
	private resolveExitSignal: (() => void) | undefined;

	constructor(options: CuaDriverClientOptions) {
		this.binaryPath = options.binaryPath;
		this.configuredSocketPath = options.socketPath;
		this.embedded = options.embedded === true;
		this.spawnImpl = options.spawnImpl ?? ((command, args, spawnOptions) => spawn(command, [...args], spawnOptions) as unknown as CuaDriverChildLike);
		this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
		this.startTimeoutMs = options.startTimeoutMs ?? 15_000;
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
		const socketPath = this.configuredSocketPath ?? defaultSocketPath();
		this.socketPath = socketPath;
		await unlink(socketPath).catch(() => undefined);

		const env: NodeJS.ProcessEnv = { ...process.env };
		if (this.embedded) env.CUA_DRIVER_EMBEDDED = "1";
		let child: CuaDriverChildLike;
		try {
			child = this.spawnImpl(this.binaryPath, cuaDriverServeArgs(socketPath, this.embedded), { stdio: ["ignore", "ignore", "pipe"], env });
		} catch (error) {
			this.socketPath = undefined;
			this.closed = true;
			throw error instanceof Error ? error : new Error(String(error));
		}
		this.child = child;
		this.exitSignal = new Promise<void>((resolve) => {
			this.resolveExitSignal = resolve;
		});

		let stderrTail = "";
		child.stderr?.on("data", (chunk) => {
			stderrTail = `${stderrTail}${String(chunk)}`.slice(-4_000);
		});
		child.on("error", (error: Error) => {
			if (this.child === child) {
				this.child = undefined;
				this.exitError = error;
			}
			this.signalExit();
			this.cleanupExitHook();
			if (!this.closed) this.notifyFatal();
		});
		child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
			if (this.child === child) {
				const exit = new CuaDriverRpcError(`cua-driver daemon exited (${code ?? signal ?? "unknown"})`, "exit");
				this.child = undefined;
				this.exitError = exit;
				this.destroyActiveSockets(exit);
			}
			this.signalExit();
			this.cleanupExitHook();
			if (!this.closed) this.notifyFatal();
		});

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			const cleanup = () => {
				clearTimeout(timer);
				if (typeof child.removeListener === "function") {
					child.removeListener("exit", onExit);
					child.removeListener("error", onError);
					child.stderr?.removeListener?.("data", onStderr);
				}
			};
			const finish = (error?: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				if (error) reject(error);
				else resolve();
			};
			const onStderr = (chunk: Buffer | string) => {
				stderrTail = `${stderrTail}${String(chunk)}`.slice(-4_000);
				if (/listening on/i.test(String(chunk))) finish();
			};
			const onError = (error: Error) => finish(error);
			const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
				finish(new CuaDriverRpcError(`cua-driver daemon exited during startup (${code ?? signal ?? "unknown"}): ${stderrTail.trim()}`, "startup_exit"));
			const timer = setTimeout(() => finish(new CuaDriverRpcError(`cua-driver daemon did not report readiness within ${this.startTimeoutMs}ms: ${stderrTail.trim()}`, "startup_timeout")), this.startTimeoutMs);
			child.on("exit", onExit);
			child.on("error", onError);
			child.stderr?.on("data", onStderr);
			// If the child emitted readiness synchronously during spawnImpl, detect it now.
			if (/listening on/i.test(stderrTail)) finish();
		}).catch(async (error) => {
			this.child = undefined;
			this.closed = true;
			const fatal = error instanceof Error ? error : new Error(String(error));
			this.exitError = fatal;
			this.cleanupExitHook();
			try { child.kill("SIGTERM"); } catch { /* already gone */ }
			await this.unlinkSocket();
			this.notifyFatal();
			throw fatal;
		});
		this.registerProcessExitCleanup(child);
	}

	/** Perform one `method:"call"` tool invocation and return its raw result envelope. */
	async callTool(name: string, args: Record<string, unknown> = {}, options: CuaDriverRequestOptions = {}): Promise<CuaDriverToolResult> {
		if (options.signal?.aborted) throw new Error("Operation aborted.");
		if (!this.child || this.closed) throw new CuaDriverRpcError("cua-driver daemon is not running", "closed");
		if (this.exitError) throw this.exitError;
		const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
		const run = async (): Promise<CuaDriverToolResult> => {
			if (options.signal?.aborted) throw new Error("Operation aborted.");
			const line = `${JSON.stringify({ method: "call", name, args })}\n`;
			const raw = await this.sendLine(line, timeoutMs, options.signal, name);
			let message: any;
			try {
				message = JSON.parse(raw);
			} catch {
				throw new CuaDriverRpcError(`cua-driver returned invalid JSON for '${name}'`, "protocol");
			}
			if (!message || message.ok !== true) {
				const code = typeof message?.exit_code === "number" ? `exit_${message.exit_code}` : "rpc_error";
				throw new CuaDriverRpcError(String(message?.error ?? `cua-driver call '${name}' failed`), code);
			}
			const result: CuaDriverToolResult = message.result && typeof message.result === "object" ? message.result : {};
			if (result.isError === true) {
				const sc = result.structuredContent && typeof result.structuredContent === "object"
					? result.structuredContent
					: {};
				const text = Array.isArray(result.content)
					? result.content
						.filter((block) => block?.type === "text" && typeof block.text === "string")
						.map((block) => block.text)
						.join(" ")
						.trim()
					: "";
				const code = typeof sc.code === "string" ? sc.code : typeof sc.reason === "string" ? sc.reason : "tool_error";
				throw new CuaDriverToolError(text || code, code, sc);
			}
			return result;
		};
		const previous = this.queue;
		let release!: () => void;
		this.queue = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await run();
		} finally {
			release();
		}
	}

	/** Structured payload of one `method:"call"` tool invocation. */
	async request<T = unknown>(name: string, args: Record<string, unknown> = {}, options: CuaDriverRequestOptions = {}): Promise<T> {
		const result = await this.callTool(name, args, options);
		return (result.structuredContent ?? {}) as T;
	}

	async close(): Promise<void> {
		if (this.closed && !this.child) return;
		this.closed = true;
		const child = this.child;
		this.child = undefined;
		this.cleanupExitHook();
		if (!child) {
			this.destroyActiveSockets(new CuaDriverRpcError("cua-driver daemon closed", "closed"));
			await this.unlinkSocket();
			this.signalExit();
			return;
		}
		const exited = this.exitSignal ?? Promise.resolve();
		try {
			await this.sendLine(`${JSON.stringify({ method: "shutdown" })}\n`, 500, undefined, "shutdown");
		} catch {
			// Daemon may close the connection before replying, or already be gone.
		}
		this.destroyActiveSockets(new CuaDriverRpcError("cua-driver daemon closed", "closed"));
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
				}),
			]);
		} finally {
			if (escalation) clearTimeout(escalation);
			if (timeout) clearTimeout(timeout);
		}
		await this.unlinkSocket();
	}

	private async sendLine(line: string, timeoutMs: number, signal: AbortSignal | undefined, label: string): Promise<string> {
		const socketPath = this.socketPath;
		if (!socketPath) throw new CuaDriverRpcError("cua-driver socket path is not configured", "closed");
		if (signal?.aborted) throw new Error("Operation aborted.");
		return await new Promise<string>((resolve, reject) => {
			let settled = false;
			let buffer = "";
			const socket = net.createConnection(socketPath);
			this.activeSockets.add(socket);
			const finish = (error?: Error, value?: string) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.activeSockets.delete(socket);
				socket.removeAllListeners();
				socket.destroy();
				if (error) reject(error);
				else resolve(value ?? "");
			};
			const onAbort = () => finish(new Error("Operation aborted."));
			const timer = setTimeout(() => finish(new CuaDriverRpcError(`cua-driver request '${label}' timed out after ${timeoutMs}ms`, "timeout")), timeoutMs);
			signal?.addEventListener("abort", onAbort, { once: true });
			socket.setEncoding("utf8");
			socket.on("connect", () => {
				try {
					socket.write(line);
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)));
				}
			});
			socket.on("data", (chunk: string) => {
				buffer += chunk;
				const newline = buffer.indexOf("\n");
				if (newline < 0) return;
				finish(undefined, buffer.slice(0, newline).trim());
			});
			socket.on("end", () => {
				const trimmed = buffer.trim();
				if (trimmed) finish(undefined, trimmed);
				else finish(new CuaDriverRpcError(`cua-driver connection closed before replying to '${label}'`, "closed"));
			});
			socket.on("close", () => {
				if (!settled) finish(new CuaDriverRpcError(`cua-driver connection closed before replying to '${label}'`, "closed"));
			});
			socket.on("error", (error) => finish(new CuaDriverRpcError(`cua-driver socket error for '${label}': ${error.message}`, "socket")));
		});
	}

	private destroyActiveSockets(error: Error): void {
		for (const socket of [...this.activeSockets]) {
			this.activeSockets.delete(socket);
			socket.removeAllListeners();
			socket.destroy(error);
		}
	}

	private async unlinkSocket(): Promise<void> {
		const socketPath = this.socketPath;
		if (!socketPath) return;
		await unlink(socketPath).catch(() => undefined);
	}

	private signalExit(): void {
		const resolve = this.resolveExitSignal;
		this.resolveExitSignal = undefined;
		resolve?.();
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

	private notifyFatal(): void {
		try {
			this.onFatal?.();
		} catch {
			// Listener errors must not mask the child failure.
		}
	}
}

/** Compatibility alias for earlier embedded-only callers. */
export const CuaDriverEmbeddedClient = CuaDriverClient;
