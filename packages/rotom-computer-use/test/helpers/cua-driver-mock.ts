import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { CuaDriverChildLike, CuaDriverSpawnOptions } from "../../src/platform/macos/cua-driver-client.ts";
import type { PlatformActRequest } from "../../src/platform/types.ts";

export class FakeChild extends EventEmitter {
	pid = 4242;
	readonly stderr = new PassThrough();
	killed = false;
	kill(): boolean {
		if (this.killed) return true;
		this.killed = true;
		queueMicrotask(() => this.emit("exit", 0, null));
		return true;
	}
}

export interface MockDaemon {
	socketPath: string;
	received: Array<any>;
	listen(): Promise<void>;
	close(): Promise<void>;
}

export async function createMockDaemon(
	handler: (message: { method: string; name?: string; args?: Record<string, unknown> }) => unknown,
): Promise<MockDaemon> {
	const dir = mkdtempSync(join(tmpdir(), "cua-driver-test-"));
	const socketPath = join(dir, "cua.sock");
	const received: Array<any> = [];
	const sockets = new Set<net.Socket>();
	let server: net.Server | undefined;
	const listen = async () => {
		if (server) return;
		server = net.createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.setEncoding("utf8");
			let buffer = "";
			socket.on("data", (chunk: string) => {
				buffer += chunk;
				let index: number;
				while ((index = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, index).trim();
					buffer = buffer.slice(index + 1);
					if (!line) continue;
					let message: any;
					try {
						message = JSON.parse(line);
					} catch {
						continue;
					}
					received.push(message);
					if (message.method === "shutdown") {
						socket.end(`${JSON.stringify({ ok: true, result: {} })}\n`);
						continue;
					}
					const response = handler(message);
					if (response === undefined) continue;
					const text = typeof response === "string" ? response : JSON.stringify(response);
					socket.write(text.endsWith("\n") ? text : `${text}\n`);
				}
			});
		});
		await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
	};
	return {
		socketPath,
		received,
		listen,
		async close() {
			for (const socket of sockets) socket.destroy();
			if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function spawnForSocket(socketPath: string, seen?: { args?: readonly string[]; env?: NodeJS.ProcessEnv }, daemon?: MockDaemon): (command: string, args: readonly string[], options: CuaDriverSpawnOptions) => CuaDriverChildLike {
	return (_command, args, options) => {
		if (seen) {
			seen.args = args;
			seen.env = options.env;
		}
		const child = new FakeChild();
		const ready = daemon ? daemon.listen() : Promise.resolve();
		void ready.then(() => child.stderr.write(`CuaDriver daemon listening on ${socketPath}\n`));
		return child as unknown as CuaDriverChildLike;
	};
}

export function apiResult(structured: Record<string, unknown>, content: Array<Record<string, unknown>> = [{ type: "text", text: "ok" }]) {
	return { ok: true, result: { content, structuredContent: structured } };
}

export function toolError(code: string, message: string) {
	return { ok: true, result: { isError: true, content: [{ type: "text", text: message }], structuredContent: { code } } };
}

export function actRequest(overrides: Partial<PlatformActRequest> = {}): PlatformActRequest {
	return {
		lookId: "look-1",
		target: { ref: "@r1" },
		policy: "default",
		action: "click",
		params: { delivery: "hid" },
		...overrides,
	} as PlatformActRequest;
}
