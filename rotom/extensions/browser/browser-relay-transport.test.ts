// Transport tests: per-request timeout/abort isolation and chunked response
// reassembly, including the cases that must fail instead of returning a result.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { BrowserRelayClientV1, BrowserRelayUnavailableErrorV1 } from "./browser-relay-client.ts";
import { RESPONSE_CHUNK_CODE_UNITS, responseChunksV1 } from "./chrome-extension/response-chunks.js";

async function chunkFixture(t: any, script: (request: any, socket: any) => void) {
	const socketPath = `/tmp/rotom-browser-relay-chunk-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`;
	const server = createServer((socket) => {
		socket.setEncoding("utf8"); let buffer = "";
		// The client destroys its socket as soon as it rejects a bad stream.
		socket.on("error", () => { /* expected when the client fails the response */ });
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				script(JSON.parse(line), socket);
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return undefined; } throw error; }
	t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
	return socketPath;
}

function readyFrame(request: any) {
	return { schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true,
		result: { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 23, nonce: request.payload.nonce,
			capabilities: ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"] } };
}

test("relay client 单个请求超时或 abort 只失败自己，不关闭共享连接", async (t) => {
	const socketPath = `/tmp/rotom-browser-relay-timeout-${process.pid}-${Date.now()}.sock`;
	const seen: any[] = [];
	const sockets = new Set<any>();
	const frame = (request: any, result: unknown) => `${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result })}\n`;
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.setEncoding("utf8"); let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				const request = JSON.parse(line);
				seen.push(request);
				if (request.operation === "hello") {
					socket.write(frame(request, { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 23, nonce: request.payload.nonce, capabilities: ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"] }));
					continue;
				}
				// `slow` is never answered: the caller times out or aborts it.
				if (request.operation === "slow") continue;
				socket.write(frame(request, { operation: request.operation }));
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return; } throw error; }
	try {
		const client = await BrowserRelayClientV1.connect({ sessionId: "session-timeout", generation: "generation-timeout", socketPath });
		// Two requests share one connection, as `browser_inspect` does across tabs.
		const slow = client.request("slow", {}, { timeoutMs: 80 });
		const sibling = client.request("tabs", {}, { timeoutMs: 2_000 });
		await assert.rejects(slow, /browser relay slow timeout/u);
		assert.deepEqual(await sibling, { operation: "tabs" }, "兄弟请求不受另一个 tab 的超时影响");
		assert.equal(client.closed, false, "单个请求超时不得关闭 client");
		assert.deepEqual(await client.request("tabs", {}), { operation: "tabs" }, "连接仍然可用");

		// A late answer for the abandoned id is dropped instead of becoming protocol damage.
		const abandoned = seen.find((request) => request.operation === "slow");
		assert.ok(abandoned, "server 必须收到过那个慢请求");
		for (const socket of sockets) socket.write(frame(abandoned, { operation: "slow", late: true }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(client.closed, false, "迟到的响应不得关闭连接");
		assert.deepEqual(await client.request("tabs", {}), { operation: "tabs" });

		// Abort is the same contract: only the aborted request fails.
		const controller = new AbortController();
		const aborted = client.request("slow", {}, { signal: controller.signal, timeoutMs: 2_000 });
		const survivor = client.request("tabs", {}, { timeoutMs: 2_000 });
		controller.abort(new Error("caller gave up"));
		await assert.rejects(aborted, /caller gave up/u);
		assert.deepEqual(await survivor, { operation: "tabs" });
		assert.equal(client.closed, false, "abort 不得关闭 client");
		client.close();
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

/** A relay that answers `hello` and lets the test push raw response frames. */

test("大响应分块：按序重组并校验摘要", async (t) => {
	const big = { documentText: "x".repeat(RESPONSE_CHUNK_CODE_UNITS * 2 + 100) };
	let client: any;
	const socketPath = await chunkFixture(t, async (request, socket) => {
		if (request.operation === "hello") { socket.write(`${JSON.stringify(readyFrame(request))}\n`); return; }
		const message = { schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result: big };
		const { digest, chunks } = await responseChunksV1(JSON.stringify(message));
		assert.ok(chunks.length >= 3, "fixture 必须产生多块");
		for (let index = 0; index < chunks.length; index += 1) {
			socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response-chunk", id: request.id, sessionId: request.sessionId, generation: request.generation, chunk: { index, count: chunks.length, sha256: digest, data: chunks[index] } })}\n`);
		}
	});
	if (!socketPath) return;
	client = await BrowserRelayClientV1.connect({ sessionId: "session-chunk", generation: "generation-chunk", socketPath });
	assert.deepEqual(await client.request("read_full", {}), big);
	client.close();
});

test("大响应分块：丢失、乱序与摘要错误都报错且不返回结果", async (t) => {
	// Each case breaks the stream differently; all three must surface as an error,
	// never as a result assembled from unverified chunks.
	const cases: Record<string, (chunks: string[]) => Array<{ index: number; data: string }>> = {
		// The head never arrives, so the response can never be assembled.
		lostHead: (chunks) => chunks.slice(1).map((data, offset) => ({ index: offset + 1, data })),
		// A middle chunk is lost: the indices jump.
		lostMiddle: (chunks) => chunks.map((data, index) => ({ index, data })).filter((entry) => entry.index !== 1),
		// Every chunk arrives, but out of order.
		outOfOrder: (chunks) => { const ordered = chunks.map((data, index) => ({ index, data })); return [ordered[1], ordered[0], ...ordered.slice(2)]; },
		// All chunks in order, one byte of content changed: only the digest can catch this.
		tampered: (chunks) => chunks.map((data, index) => ({ index, data: index === 1 ? `${data.slice(0, -1)}!` : data })),
	};
	for (const [name, transform] of Object.entries(cases)) {
		let failure: Error | undefined;
		const socketPath = await chunkFixture(t, async (request: any, socket: any) => {
			if (request.operation === "hello") { socket.write(`${JSON.stringify(readyFrame(request))}\n`); return; }
			const message = { schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result: { documentText: "y".repeat(RESPONSE_CHUNK_CODE_UNITS * 2) } };
			const { digest, chunks } = await responseChunksV1(JSON.stringify(message));
			assert.equal(chunks.length, 3, "fixture 必须产生三块");
			for (const { index, data } of transform(chunks)) {
				if (socket.destroyed) return;
				socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response-chunk", id: request.id, sessionId: request.sessionId, generation: request.generation, chunk: { index, count: chunks.length, sha256: digest, data } })}\n`);
			}
		});
		if (!socketPath) return;
		const client = await BrowserRelayClientV1.connect({ sessionId: "session-chunk", generation: "generation-chunk", socketPath });
		await client.request("read_full", {}, { timeoutMs: 3_000 }).then(() => undefined, (error: Error) => { failure = error; });
		client.close();
		assert.ok(failure, `${name} 必须报错而不是返回结果`);
		assert.match(failure.message, /chunk|摘要/u, `${name}: ${failure.message}`);
	}
});
