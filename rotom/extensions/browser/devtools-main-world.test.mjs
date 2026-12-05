import assert from "node:assert/strict";
import test from "node:test";
import { MAIN_WORLD_NAME_PREFIX_V1, evaluateInMainWorldV1, mainWorldNameV1 } from "./chrome-extension/devtools-main-world.js";

function fakeChannel(overrides = {}) {
	const calls = [];
	const command = async (method, parameters) => {
		calls.push({ method, parameters });
		if (overrides[method]) return overrides[method](parameters);
		if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "FRAME" } } };
		if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
		if (method === "Runtime.evaluate") return { result: { type: "object", objectId: "iso-document" } };
		if (method === "DOM.describeNode") return { node: { backendNodeId: 42 } };
		if (method === "DOM.resolveNode") return { object: { objectId: "main-document" } };
		if (method === "Runtime.callFunctionOn") return { result: { type: "string", value: "ok" } };
		if (method === "Runtime.releaseObject") return {};
		throw new Error(`unexpected ${method}`);
	};
	return { calls, command };
}

test("main world evaluate 走隔离世界取 document，再回到主世界调用，不用 Runtime.enable", async () => {
	const { calls, command } = fakeChannel();
	const reply = await evaluateInMainWorldV1({ command, expression: "document.title", worldName: "rotom-devtools-main-fixed" });
	assert.deepEqual(calls.map((call) => call.method), ["Page.getFrameTree", "Page.createIsolatedWorld", "Runtime.evaluate", "DOM.describeNode", "Runtime.releaseObject", "DOM.resolveNode", "Runtime.callFunctionOn", "Runtime.releaseObject"]);
	assert.equal(calls.some((call) => call.method === "Runtime.enable"), false);
	assert.deepEqual(calls[1].parameters, { frameId: "FRAME", worldName: "rotom-devtools-main-fixed" });
	assert.equal(calls[2].parameters.contextId, 7, "document 只从隔离世界取");
	assert.equal(calls[2].parameters.returnByValue, false);
	assert.equal(calls[3].parameters.objectId, "iso-document");
	assert.deepEqual(calls[4].parameters, { objectId: "iso-document" }, "隔离世界的 document 句柄用完就释放");
	assert.deepEqual(calls[5].parameters, { backendNodeId: 42 }, "不指定 executionContextId 才落到 frame 的主世界");
	assert.equal(calls[6].parameters.objectId, "main-document");
	assert.equal(calls[6].parameters.generatePreview, false);
	assert.match(calls[6].parameters.functionDeclaration, /return \(document\.title\n\);/u);
	assert.deepEqual(calls[7].parameters, { objectId: "main-document" }, "对象必须释放，不能钉住文档");
	assert.deepEqual(reply, { result: { type: "string", value: "ok" } });
});

test("世界名每次不同，避免复用到失效的 contextId", () => {
	const names = new Set(Array.from({ length: 50 }, (_, index) => mainWorldNameV1(() => index / 50)));
	assert.equal(names.size, 50);
	assert.equal([...names][0].startsWith(`${MAIN_WORLD_NAME_PREFIX_V1}-`), true);
	assert.match(mainWorldNameV1(() => 0), /-00000000$/u);
});

test("消息拿到前不留下主世界对象，异常也照样释放", async () => {
	const failures = [
		["Page.getFrameTree", {}, /devtools frame unavailable/u],
		["Page.createIsolatedWorld", {}, /isolated world unavailable/u],
		["Runtime.evaluate", {}, /devtools document unavailable/u],
		["DOM.describeNode", { node: {} }, /document identity unavailable/u],
		["DOM.resolveNode", { object: {} }, /main world object unavailable/u],
	];
	for (const [method, reply, pattern] of failures) {
		const released = [];
		const { command } = fakeChannel({ [method]: () => reply });
		const channel = async (name, parameters) => { if (name === "Runtime.releaseObject") released.push(parameters); return command(name, parameters); };
		await assert.rejects(() => evaluateInMainWorldV1({ command: channel, expression: "1" }), pattern);
		// The isolated document handle exists from `Runtime.evaluate` on, so it is released;
		// the main-world object is only ever created by a successful resolve.
		assert.deepEqual(released, method === "DOM.describeNode" || method === "DOM.resolveNode" ? [{ objectId: "iso-document" }] : [], `${method} 失败时只释放已经拿到手的对象`);
	}
	const released = [];
	const { command } = fakeChannel({ "Runtime.callFunctionOn": () => { throw new Error("execution terminated"); } });
	await assert.rejects(() => evaluateInMainWorldV1({ command, expression: "1" }), /execution terminated/u);
});

test("表达式与命令通道必填，返回值原样透传", async () => {
	const { command } = fakeChannel();
	await assert.rejects(() => evaluateInMainWorldV1({ command, expression: "" }), /expression invalid/u);
	await assert.rejects(() => evaluateInMainWorldV1({ command: undefined, expression: "1" }), /command channel unavailable/u);
	const threw = fakeChannel({ "Runtime.callFunctionOn": () => { throw new Error("boom"); } });
	await assert.rejects(() => evaluateInMainWorldV1({ command: threw.command, expression: "1" }), /boom/u);
	const empty = fakeChannel({ "Runtime.callFunctionOn": () => undefined });
	assert.deepEqual(await evaluateInMainWorldV1({ command: empty.command, expression: "1" }), {});
});