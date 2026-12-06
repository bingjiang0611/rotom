// Local relay client: socket connect, hello handshake, capability gate and the
// request/response transport with response reassembly.
//
// Only a missing or refused socket proves the relay unavailable before any request.
// Timeouts, permission errors, handshake mismatches and page text are not fallback
// evidence; they stay ordinary errors.
import { createHash, randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { RESPONSE_MAX_BYTES } from "./chrome-extension/response-chunks.js";
import { browserTabQuotasFromEnvV1 } from "./chrome-extension/tab-quotas.js";
import { browserRelaySocketPathV1 } from "./platform-paths.mjs";
import { BROWSER_RELAY_COORDINATE_CLICK_CAPABILITY_V1, BROWSER_RELAY_FULL_READ_CAPABILITY_V1, BROWSER_RELAY_KEYPRESS_CAPABILITY_V1, BROWSER_RELAY_MULTI_CLIENT_CAPABILITY_V1, BROWSER_RELAY_PAGE_ALERT_CAPABILITY_V1, BROWSER_RELAY_PROTOCOL_REVISION_V1, BROWSER_RELAY_QUERY_CAPABILITY_V1, BROWSER_RELAY_TARGET_STATE_CAPABILITY_V1, MAX_RELAY_SCREENSHOT_BYTES, MAX_WIRE_BYTES, type BrowserPrincipalV1, browserPrincipalV1, canonicalBrowserUrlV1, record, safeModelTextV1, safeString } from "./browser-relay.ts";
import { type BrowserObservationV1, sanitizeBrowserObservationV1 } from "./browser-relay-sanitize.ts";

type ReassemblingResponseV1 = {
	count: number;
	sha256: string;
	parts: Map<number, string>;
	bytes: number;
};

type PendingRequestV1 = {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
	abort?: () => void;
};

export interface BrowserRelayConnectInputV1 {
	sessionId: string;
	generation?: string;
	socketPath?: string;
	timeoutMs?: number;
	principal?: Partial<BrowserPrincipalV1>;
	/** Test-only override; production reads ROTOM_BROWSER_MAX_* from the environment. */
	tabQuotas?: ReturnType<typeof browserTabQuotasFromEnvV1>;
}

// Only a missing/refused local socket proves Relay unavailable before any request.
// Timeouts, permissions, handshake/identity errors and page text are not fallback evidence.
export class BrowserRelayUnavailableErrorV1 extends Error {
	constructor(cause: Error) {
		const code = (cause as NodeJS.ErrnoException).code;
		const reason = code === "ENOENT" ? "本机 socket 缺失（ENOENT）" : code === "ECONNREFUSED" ? "本机 socket 拒绝连接（ECONNREFUSED）" : "本机 socket 缺失或拒绝连接";
		super(`browser relay 不可用：${reason}；这不证明未安装，请用 /browser status 只读核对连接状态`, { cause });
		this.name = "BrowserRelayUnavailableErrorV1";
	}
}

export class BrowserRelayClientV1 {
	readonly sessionId: string;
	readonly agentId: string;
	readonly rootSessionId: string;
	readonly generation: string;
	readonly socketPath: string;
	/** Operator overrides for the tab quotas; sent once per handshake. */
	readonly tabQuotas: ReturnType<typeof browserTabQuotasFromEnvV1>;
	#socket: Socket;
	#leaseToken: string | undefined;
	#keepTabs = false;
	#capabilities: string[] = [];
	#buffer = "";
	#pending = new Map<string, PendingRequestV1>();
	#chunks = new Map<string, ReassemblingResponseV1>();
	#closed = false;

	private constructor(socket: Socket, input: BrowserRelayConnectInputV1) {
		this.#socket = socket;
		this.sessionId = safeString(input.sessionId, "sessionId", 512);
		const principal = browserPrincipalV1(this.sessionId, input.principal);
		this.agentId = principal.agentId;
		this.rootSessionId = principal.rootSessionId;
		this.#leaseToken = principal.leaseToken;
		this.#keepTabs = principal.keepTabs === true;
		this.generation = input.generation ?? randomUUID();
		this.socketPath = input.socketPath ?? browserRelaySocketPathV1();
		this.tabQuotas = input.tabQuotas ?? browserTabQuotasFromEnvV1(process.env);
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => this.#onData(chunk));
		socket.on("error", (error) => this.#fail(error));
		socket.on("close", () => this.#fail(new Error("browser relay socket 已关闭")));
	}

	static async connect(input: BrowserRelayConnectInputV1): Promise<BrowserRelayClientV1> {
		const socketPath = input.socketPath ?? browserRelaySocketPathV1();
		const timeoutMs = input.timeoutMs ?? 30_000;
		const deadline = Date.now() + timeoutMs;
		const socket = await new Promise<Socket>((resolve, reject) => {
			const candidate = connect(socketPath);
			const timer = setTimeout(() => { candidate.destroy(); reject(new Error("browser relay 连接超时；请确认 Chrome 扩展已启用")); }, Math.max(1, Math.min(3_000, timeoutMs)));
			candidate.once("connect", () => { clearTimeout(timer); resolve(candidate); });
			candidate.once("error", (error: NodeJS.ErrnoException) => {
				clearTimeout(timer);
				reject(error.code === "ENOENT" || error.code === "ECONNREFUSED"
					? new BrowserRelayUnavailableErrorV1(error)
					: new Error("browser relay 连接失败；请检查本机配置与权限", { cause: error }));
			});
		});
		const client = new BrowserRelayClientV1(socket, { ...input, socketPath });
		try {
			const handshakeRemainingMs = deadline - Date.now();
			if (handshakeRemainingMs <= 0) throw new Error("browser relay 连接超时；请确认 Chrome 扩展已启用");
			const nonce = randomUUID();
			const ready = await client.request("hello", {
				nonce,
				agentId: client.agentId,
				rootSessionId: client.rootSessionId,
				...(client.#leaseToken === undefined ? {} : { leaseToken: client.#leaseToken }),
				...(client.#keepTabs ? { keepTabs: true } : {}),
				tabQuotas: client.tabQuotas,
			}, { timeoutMs: Math.max(1, handshakeRemainingMs) });
			if (!record(ready) || ready.schemaVersion !== 1 || ready.kind !== "rotom-browser-relay-ready" || ready.nonce !== nonce || !Number.isSafeInteger(ready.protocolRevision) || (ready.protocolRevision as number) < BROWSER_RELAY_PROTOCOL_REVISION_V1 || !Array.isArray(ready.capabilities) || !ready.capabilities.includes(BROWSER_RELAY_FULL_READ_CAPABILITY_V1) || !ready.capabilities.includes(BROWSER_RELAY_MULTI_CLIENT_CAPABILITY_V1) || !ready.capabilities.includes(BROWSER_RELAY_COORDINATE_CLICK_CAPABILITY_V1) || !ready.capabilities.includes(BROWSER_RELAY_TARGET_STATE_CAPABILITY_V1) || !ready.capabilities.includes(BROWSER_RELAY_PAGE_ALERT_CAPABILITY_V1) || !ready.capabilities.includes(BROWSER_RELAY_KEYPRESS_CAPABILITY_V1) || !ready.capabilities.includes(BROWSER_RELAY_QUERY_CAPABILITY_V1)) throw new Error("browser relay 版本过旧；请在 chrome://extensions 重载 Rotom Browser Relay");
			// An older extension ignores the principal fields, so absence stays compatible;
			// a different reported identity means this handshake landed on another principal.
			if ((ready.agentId !== undefined && ready.agentId !== client.agentId) || (ready.rootSessionId !== undefined && ready.rootSessionId !== client.rootSessionId)) throw new Error("browser relay 返回的 browser principal 与本进程不一致；请重载 Rotom Browser Relay");
			client.#capabilities = (ready.capabilities as unknown[]).filter((value): value is string => typeof value === "string");
			return client;
		} catch (error) {
			client.close();
			const failure = error instanceof Error ? error : new Error(String(error));
			if (/browser relay busy; another operation is active/iu.test(failure.message)) throw new Error("browser relay 协议过旧且仍使用单 client busy 仲裁；请在 chrome://extensions 重载 Rotom Browser Relay", { cause: failure });
			throw failure;
		}
	}

	get closed(): boolean { return this.#closed; }
	/** Lease token this session was started with; absent for the main agent. */
	get leaseToken(): string | undefined { return this.#leaseToken; }
	get keepTabs(): boolean { return this.#keepTabs; }

	/** Refuse an operation locally when the installed extension cannot serve it. */
	requireCapability(capability: string, message: string): void {
		if (!this.#capabilities.includes(capability)) throw new Error(message);
	}

	async request(operation: string, payload: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
		if (this.#closed) throw new Error("browser relay client 已关闭");
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("browser relay request aborted");
		const id = randomUUID();
		const message = { schemaVersion: 1, kind: "request", id, sessionId: this.sessionId, generation: this.generation, operation: safeString(operation, "operation", 128), payload };
		const encoded = `${JSON.stringify(message)}\n`;
		if (Buffer.byteLength(encoded, "utf8") > MAX_WIRE_BYTES) throw new Error("browser relay request 超过 1 MiB");
		const result = new Promise<unknown>((resolve, reject) => {
			// A timeout or an abort belongs to this one request. Dropping the whole connection
			// would reject every other tab's in-flight request sharing the session, so only
			// protocol damage (invalid frame, digest mismatch, buffer overflow, socket closed)
			// retires the client. The abandoned id stays out of `#pending`, so an answer that
			// arrives later finds nothing to resolve and is dropped.
			const timer = setTimeout(() => {
				const error = new Error(`browser relay ${operation} timeout`);
				this.#pending.delete(id);
				reject(error);
			}, options.timeoutMs ?? 30_000);
			const pending: PendingRequestV1 = { resolve, reject, timer };
			if (options.signal) {
				const abort = () => {
					const error = options.signal!.reason instanceof Error ? options.signal!.reason : new Error("browser relay request aborted");
					this.#pending.delete(id);
					clearTimeout(timer);
					options.signal!.removeEventListener("abort", abort);
					reject(error);
				};
				options.signal.addEventListener("abort", abort, { once: true });
				pending.abort = () => options.signal!.removeEventListener("abort", abort);
			}
			this.#pending.set(id, pending);
		});
		const write = new Promise<void>((resolve, reject) => {
			this.#socket.write(encoded, (error) => error ? reject(error) : resolve());
		});
		try { await write; }
		catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			const pending = this.#pending.get(id);
			if (pending) { this.#pending.delete(id); clearTimeout(pending.timer); pending.abort?.(); pending.reject(failure); }
			this.#fail(failure);
		}
		return result;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#socket.destroy();
		this.#fail(new Error("browser relay client closed"));
	}

	#onData(chunk: string): void {
		this.#buffer += chunk;
		if (Buffer.byteLength(this.#buffer, "utf8") > MAX_WIRE_BYTES * 2) return this.#fail(new Error("browser relay response buffer 超限"));
		for (;;) {
			const newline = this.#buffer.indexOf("\n");
			if (newline < 0) break;
			const line = this.#buffer.slice(0, newline);
			this.#buffer = this.#buffer.slice(newline + 1);
			if (!line) continue;
			let frame: unknown;
			try { frame = JSON.parse(line); } catch { return this.#fail(new Error("browser relay response JSON 无效")); }
			if (!record(frame) || frame.schemaVersion !== 1 || (frame.kind !== "response" && frame.kind !== "response-chunk")
				|| typeof frame.id !== "string" || frame.sessionId !== this.sessionId || frame.generation !== this.generation) return this.#fail(new Error("browser relay response binding 无效"));
			if (frame.kind === "response-chunk") {
				let message: { id: string; text: string } | undefined;
				try { message = this.#acceptChunk(frame.id, frame.chunk); } catch (error) { return this.#fail(error instanceof Error ? error : new Error(String(error))); }
				if (!message) continue;
				let reassembled: unknown;
				try { reassembled = JSON.parse(message.text); } catch { return this.#fail(new Error("browser relay response JSON 无效")); }
				if (!record(reassembled) || reassembled.kind !== "response" || reassembled.id !== message.id || typeof reassembled.ok !== "boolean") return this.#fail(new Error("browser relay response binding 无效"));
				frame = reassembled;
			} else if (typeof frame.ok !== "boolean") return this.#fail(new Error("browser relay response binding 无效"));
			const pending = this.#pending.get(frame.id as string);
			if (!pending) continue;
			this.#pending.delete(frame.id as string);
			clearTimeout(pending.timer);
			pending.abort?.();
			if (frame.ok) pending.resolve(frame.result);
			else pending.reject(new Error(typeof frame.error === "string" ? safeModelTextV1(frame.error, 1_024) : "browser relay request failed"));
		}
	}

	/** Collect one chunk; returns the verified message only after the last one. */
	#acceptChunk(id: string, raw: unknown): { id: string; text: string } | undefined {
		if (!record(raw) || !Number.isSafeInteger(raw.index) || !Number.isSafeInteger(raw.count) || typeof raw.data !== "string" || typeof raw.sha256 !== "string") throw new Error("browser relay response chunk 无效");
		const index = raw.index as number; const count = raw.count as number;
		if (index < 0 || count < 1 || index >= count) throw new Error("browser relay response chunk 无效");
		let partial = this.#chunks.get(id);
		if (!partial) {
			// The first chunk of an unknown response must be index 0; anything else
			// means the head was lost on the way here.
			if (index !== 0) throw new Error("browser relay response chunk 顺序无效");
			partial = { count, sha256: raw.sha256, parts: new Map(), bytes: 0 };
			this.#chunks.set(id, partial);
		}
		if (partial.count !== count || partial.sha256 !== raw.sha256) throw new Error("browser relay response chunk 契约不一致");
		if (index !== partial.parts.size) throw new Error(partial.parts.has(index) ? "browser relay response chunk 重复" : "browser relay response chunk 缺失或乱序");
		partial.parts.set(index, raw.data);
		partial.bytes += Buffer.byteLength(raw.data, "utf8");
		if (partial.bytes > RESPONSE_MAX_BYTES) throw new Error("browser relay response 超过上限");
		if (partial.parts.size < count) return undefined;
		this.#chunks.delete(id);
		let text = "";
		for (let position = 0; position < count; position += 1) text += partial.parts.get(position) ?? "";
		// The digest covers the exact text the service worker hashed; a mismatch means
		// corrupted or substituted content, never a usable result.
		if (createHash("sha256").update(text, "utf8").digest("hex") !== partial.sha256) throw new Error("browser relay response 摘要不匹配");
		return { id, text };
	}

	#fail(error: Error): void {
		if (!this.#closed) { this.#closed = true; this.#socket.destroy(); }
		for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.abort?.(); pending.reject(error); }
		this.#pending.clear();
	}
}
