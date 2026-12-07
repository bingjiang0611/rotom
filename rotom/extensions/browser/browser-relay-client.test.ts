// Client tests: connect, hello handshake, capability gate, principal propagation and
// the busy-protocol migration message, against local fixture sockets.
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import { BROWSER_MAIN_AGENT_ID_V1, BROWSER_RELAY_TRANSFER_CAPABILITY_V1, browserPrincipalV1 } from "./browser-relay.ts";
import { BrowserRelayClientV1, BrowserRelayUnavailableErrorV1 } from "./browser-relay-client.ts";

test("missing local Relay socket is typed pre-dispatch unavailability", async () => {
	await assert.rejects(BrowserRelayClientV1.connect({ sessionId: "missing", socketPath: `/tmp/pi-relay-missing-${process.pid}-${Date.now()}.sock` }), (error: Error) => {
		assert.ok(error instanceof BrowserRelayUnavailableErrorV1);
		assert.equal((error.cause as NodeJS.ErrnoException).code, "ENOENT");
		assert.match(error.message, /socket 缺失（ENOENT）.*不证明未安装.*\/browser status/u);
		return true;
	});
});

test("connect without explicit socketPath resolves platform default path instead of throwing ReferenceError", async () => {
	const previousHome = process.env.HOME;
	const previousXdg = process.env.XDG_RUNTIME_DIR;
	const isolated = `/tmp/r-${process.pid}`;
	process.env.HOME = isolated;
	process.env.XDG_RUNTIME_DIR = isolated;
	try {
		await assert.rejects(BrowserRelayClientV1.connect({ sessionId: "default-path" }), (error: Error) => {
			assert.ok(error instanceof BrowserRelayUnavailableErrorV1, `expected BrowserRelayUnavailableErrorV1, got ${error?.name}: ${error?.message}`);
			assert.equal((error.cause as NodeJS.ErrnoException).code, "ENOENT");
			return true;
		});
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = previousXdg;
	}
});

test("unavailability diagnostics only expose allowlisted connection metadata", () => {
	const cause = Object.assign(new Error("private socket path and arbitrary error body"), { code: "ECONNREFUSED" });
	const error = new BrowserRelayUnavailableErrorV1(cause);
	assert.match(error.message, /socket 拒绝连接（ECONNREFUSED）/u);
	assert.equal(error.cause, cause);
	assert.equal(error.message.includes(cause.message), false);
});

test("relay client 绑定 session/generation 并拒绝错误 response", async (t) => {
	const socketPath = `/tmp/rotom-browser-relay-test-${process.pid}-${Date.now()}.sock`;
	let requestCount = 0;
	const server = createServer((socket) => {
		socket.setEncoding("utf8"); let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				const request = JSON.parse(line); requestCount++;
				if (request.operation === "fixture-error") {
					socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: false, error: `password=fixture\u0000${"x".repeat(2_000)}` })}\n`);
					continue;
				}
				const result = request.operation === "hello" ? { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 26, nonce: request.payload.nonce, capabilities: ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"] } : { operation: request.operation };
				socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result })}\n`);
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return; } throw error; }
	try {
		const client = await BrowserRelayClientV1.connect({ sessionId: "session-1", generation: "generation-1", socketPath });
		assert.deepEqual(await client.request("tabs", {}), { operation: "tabs" });
		assert.equal(requestCount, 2);
		await assert.rejects(client.request("fixture-error", {}), (error: Error) => {
			assert.equal(error.message, (`password=fixture\u0000${"x".repeat(2_000)}`).slice(0, 1_024).replace("\u0000", ""));
			return true;
		});
		assert.equal(requestCount, 3);
		client.close();
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("relay client hello 携带 browser principal，并从环境变量解析子 agent 身份", async (t) => {
	const socketPath = `/tmp/rotom-browser-relay-principal-${process.pid}-${Date.now()}.sock`;
	const hellos: any[] = [];
	const acceptedSockets = new Set<Socket>();
	let echoFields = true;
	let reportedPrincipal: { agentId: string; rootSessionId: string } | undefined;
	const server = createServer((socket) => {
		acceptedSockets.add(socket);
		socket.once("close", () => acceptedSockets.delete(socket));
		socket.setEncoding("utf8"); let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				const request = JSON.parse(line);
				if (request.operation === "hello") hellos.push(request.payload);
				// `echoFields: false` models an extension that predates principals.
				const result = { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 26,
					nonce: request.payload.nonce,
					...(echoFields ? { agentId: reportedPrincipal?.agentId ?? request.payload.agentId, rootSessionId: reportedPrincipal?.rootSessionId ?? request.payload.rootSessionId } : {}),
					capabilities: ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"] };
				socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result })}\n`);
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return; } throw error; }
	const saved = { agent: process.env.ROTOM_BROWSER_AGENT_ID, root: process.env.ROTOM_BROWSER_ROOT_SESSION, lease: process.env.ROTOM_BROWSER_LEASE, maxTabs: process.env.ROTOM_BROWSER_MAX_TABS, maxOrigin: process.env.ROTOM_BROWSER_MAX_TABS_PER_ORIGIN };
	try {
		delete process.env.ROTOM_BROWSER_AGENT_ID;
		delete process.env.ROTOM_BROWSER_ROOT_SESSION;
		delete process.env.ROTOM_BROWSER_LEASE;
		const main = await BrowserRelayClientV1.connect({ sessionId: "session-main", socketPath });
		assert.equal(main.agentId, BROWSER_MAIN_AGENT_ID_V1);
		assert.equal(main.rootSessionId, "session-main");
		assert.deepEqual(hellos[0], { nonce: hellos[0].nonce, agentId: "main", rootSessionId: "session-main", tabQuotas: { maxAgents: 8, maxTabsPerAgent: 4, maxTabs: 24, maxTabsPerOrigin: 2 } }, "旧客户端字段缺省时按主 agent 处理，且新客户端必须显式上报配额");
		main.close();

		process.env.ROTOM_BROWSER_AGENT_ID = "run_7f3a";
		process.env.ROTOM_BROWSER_ROOT_SESSION = "session-root";
		process.env.ROTOM_BROWSER_LEASE = "lease-token-1";
		const child = await BrowserRelayClientV1.connect({ sessionId: "session-child", socketPath });
		assert.equal(child.agentId, "run_7f3a");
		assert.equal(child.rootSessionId, "session-root");
		assert.deepEqual({ ...hellos[1], nonce: undefined }, { nonce: undefined, agentId: "run_7f3a", rootSessionId: "session-root", leaseToken: "lease-token-1", tabQuotas: { maxAgents: 8, maxTabsPerAgent: 4, maxTabs: 24, maxTabsPerOrigin: 2 } });
		child.close();

		// Quota overrides travel with the handshake; the service worker enforces them.
		delete process.env.ROTOM_BROWSER_AGENT_ID;
		delete process.env.ROTOM_BROWSER_ROOT_SESSION;
		delete process.env.ROTOM_BROWSER_LEASE;
		process.env.ROTOM_BROWSER_MAX_TABS = "5";
		process.env.ROTOM_BROWSER_MAX_TABS_PER_ORIGIN = "0";
		try {
			const overridden = await BrowserRelayClientV1.connect({ sessionId: "session-quota", socketPath });
			overridden.close();
			assert.deepEqual(hellos[hellos.length - 1].tabQuotas, { maxAgents: 8, maxTabsPerAgent: 4, maxTabs: 5, maxTabsPerOrigin: 0 }, "环境变量覆盖要进入 hello，包含 0");
			process.env.ROTOM_BROWSER_MAX_TABS = "abc";
			await assert.rejects(BrowserRelayClientV1.connect({ sessionId: "session-quota-bad", socketPath }), /ROTOM_BROWSER_MAX_TABS 必须是/u);
		} finally {
			delete process.env.ROTOM_BROWSER_MAX_TABS;
			delete process.env.ROTOM_BROWSER_MAX_TABS_PER_ORIGIN;
		}

		echoFields = false;
		const legacyReady = await BrowserRelayClientV1.connect({ sessionId: "session-legacy", socketPath, principal: { agentId: "run_legacy", rootSessionId: "session-root" } });
		assert.equal(legacyReady.agentId, "run_legacy", "旧扩展不回显身份时握手仍成立");
		legacyReady.close();

		echoFields = true;
		reportedPrincipal = { agentId: "run_other", rootSessionId: "session-other" };
		await assert.rejects(BrowserRelayClientV1.connect({ sessionId: "session-mismatch", socketPath, principal: { agentId: "run_mismatch", rootSessionId: "session-root" } }),
			/browser principal 与本进程不一致/u);
	} finally {
		for (const [key, value] of [["ROTOM_BROWSER_AGENT_ID", saved.agent], ["ROTOM_BROWSER_ROOT_SESSION", saved.root], ["ROTOM_BROWSER_LEASE", saved.lease], ["ROTOM_BROWSER_MAX_TABS", saved.maxTabs], ["ROTOM_BROWSER_MAX_TABS_PER_ORIGIN", saved.maxOrigin]] as const) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		for (const socket of acceptedSockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("client 只对 transfer 要求 cross-agent-transfer 能力，旧扩展仍能连上", async (t) => {
	const socketPath = `/tmp/rotom-browser-relay-capability-${process.pid}-${Date.now()}.sock`;
	let extraCapabilities: string[] = [];
	const server = createServer((socket) => {
		socket.setEncoding("utf8"); let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				const request = JSON.parse(line);
				const result = { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 26, nonce: request.payload.nonce, capabilities: ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query", ...extraCapabilities] };
				socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result })}\n`);
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return; } throw error; }
	try {
		const legacy = await BrowserRelayClientV1.connect({ sessionId: "session-legacy", socketPath });
		assert.throws(() => legacy.requireCapability(BROWSER_RELAY_TRANSFER_CAPABILITY_V1, "请重载扩展"), /请重载扩展/u, "缺能力时本地拒绝，不发请求");
		assert.doesNotThrow(() => legacy.requireCapability("snapshot-query", "unused"), "已声明能力可用");
		legacy.close();

		extraCapabilities = ["cross-agent-transfer"];
		const current = await BrowserRelayClientV1.connect({ sessionId: "session-current", socketPath });
		assert.doesNotThrow(() => current.requireCapability(BROWSER_RELAY_TRANSFER_CAPABILITY_V1, "unused"));
		current.close();
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test("relay client 遇到 protocol 14 busy 时明确要求重载而不等待接管", async (t) => {
	const socketPath = `/tmp/rotom-browser-relay-busy-${process.pid}-${Date.now()}.sock`;
	let connections = 0;
	const server = createServer((socket) => {
		connections += 1;
		const connection = connections;
		socket.setEncoding("utf8"); let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				const request = JSON.parse(line);
				if (connection === 1) {
					socket.end(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: false, error: "browser relay busy; another operation is active" })}\n`);
					continue;
				}
				const result = { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision: 26, nonce: request.payload.nonce, capabilities: ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"] };
				socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result })}\n`);
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return; } throw error; }
	try {
		await assert.rejects(BrowserRelayClientV1.connect({ sessionId: "session-busy", generation: "generation-busy", socketPath, timeoutMs: 1_000 }), (error: Error) => {
			assert.match(error.message, /协议过旧.*重载/u);
			assert.equal(error instanceof BrowserRelayUnavailableErrorV1, false);
			return true;
		});
		assert.equal(connections, 1);
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

for (const [protocolRevision, capabilities] of [
	[19, ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"]],
	[20, ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress", "snapshot-query"]],
	[21, ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "targeted-keypress"]],
	[21, ["virtualized-frame-scroll", "multi-client-multiplex", "coordinate-click", "interaction-target-state", "page-alert-readback", "snapshot-query"]],
	[21, ["virtualized-frame-scroll", "multi-client-multiplex", "targeted-keypress", "snapshot-query"]],
] as const) test(`relay client 拒绝旧协议或缺少必需 capability: ${protocolRevision}/${capabilities.length}`, async (t) => {
	const socketPath = `/tmp/rotom-browser-relay-old-ready-${process.pid}-${Date.now()}.sock`;
	const server = createServer((socket) => {
		socket.setEncoding("utf8"); let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n"); if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (!line) continue;
				const request = JSON.parse(line);
				const result = { schemaVersion: 1, kind: "rotom-browser-relay-ready", protocolRevision, nonce: request.payload.nonce, capabilities };
				socket.write(`${JSON.stringify({ schemaVersion: 1, kind: "response", id: request.id, sessionId: request.sessionId, generation: request.generation, ok: true, result })}\n`);
			}
		});
	});
	try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("sandbox 禁止 Unix socket listen"); return; } throw error; }
	try {
		await assert.rejects(BrowserRelayClientV1.connect({ sessionId: "session-old-ready", generation: "generation-old-ready", socketPath, timeoutMs: 1_000 }), /版本过旧.*重载/u);
	} finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
