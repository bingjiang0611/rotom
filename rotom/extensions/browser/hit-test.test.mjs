import assert from "node:assert/strict";
import test from "node:test";
import { HIT_TEST_ACTIONS_V1, HIT_TEST_MAX_ATTEMPTS_V1, hitTestNodeFactsV1, hitTestRefusalForTargetStateV1, hitTestRequiredV1, occlusionRefusalV1, occlusionVerdictV1 } from "./chrome-extension/hit-test.js";
import { hitTestPointV1 } from "./chrome-extension/relay-dispatch.js";
import { recordConsoleEvent, recordNetworkEvent, consoleCapture } from "./chrome-extension/relay-capture.js";

test("hit-test 覆盖点按类动作，且只有显式 force 才跳过", () => {
	for (const action of ["click", "dblclick", "right_click", "hover", "type"]) assert.equal(hitTestRequiredV1(action, undefined), true, action);
	for (const action of ["scroll", "keypress", "select", "upload", "dialog", "drag"]) assert.equal(hitTestRequiredV1(action, undefined), false, action);
	assert.equal(hitTestRequiredV1("click", true), false, "force 是唯一豁免，且默认不存在");
	assert.equal(hitTestRequiredV1("click", false), true);
	assert.equal(HIT_TEST_ACTIONS_V1.includes("scroll"), false, "滚动不派发到目标控件上");
	assert.equal(HIT_TEST_MAX_ATTEMPTS_V1, 3, "短暂遮挡的重试必须有界");
});

test("hit-test 节点身份只读属性表，不回传页面文本", () => {
	assert.deepEqual(hitTestNodeFactsV1({ nodeName: "DIV", localName: "div", attributes: ["role", "button", "aria-label", "Save changes", "id", "save"] }),
		{ nodeName: "div", role: "button", label: "Save changes", id: "save" });
	assert.deepEqual(hitTestNodeFactsV1({ nodeName: "DIV", attributes: ["aria-label", "first", "aria-label", "second"] }).label, "first", "同名属性取第一个");
	assert.deepEqual(hitTestNodeFactsV1({ nodeName: "SPAN", attributes: ["title", "Close", "name", "ignored"] }).label, "Close");
	assert.deepEqual(hitTestNodeFactsV1({ nodeName: "#DOCUMENT" }).nodeName, "#document");
	assert.deepEqual(hitTestNodeFactsV1(undefined), { nodeName: "", role: "", label: "", id: "" });
	assert.deepEqual(hitTestNodeFactsV1({ nodeName: "A", attributes: ["value", "hunter2"] }), { nodeName: "a", role: "", label: "", id: "" }, "value 不属于身份摘要");
	assert.equal(hitTestNodeFactsV1({ nodeName: "A", attributes: ["aria-label", "x".repeat(300)] }).label.length, 128);
	assert.equal(hitTestNodeFactsV1({ nodeName: "a".repeat(300) }).nodeName.length, 64);
});

test("遮挡判定区分自身/后代/祖先与真正遮挡", () => {
	const target = 500;
	assert.deepEqual(occlusionVerdictV1({ targetBackendNodeId: target, targetChain: [500, 90, 2], hit: { backendNodeId: 500 } }), { occluded: false, relation: "self" });
	assert.deepEqual(occlusionVerdictV1({ targetBackendNodeId: target, targetChain: [500, 90, 2], hit: { backendNodeId: 700, chain: [700, 500, 90] } }), { occluded: false, relation: "descendant" });
	assert.deepEqual(occlusionVerdictV1({ targetBackendNodeId: target, targetChain: [500, 90, 2], hit: { backendNodeId: 90 } }), { occluded: false, relation: "ancestor" }, "pointer-events:none 的图标会命中父控件");
	const covered = occlusionVerdictV1({ targetBackendNodeId: target, targetChain: [500, 90, 2], hit: { backendNodeId: 900, chain: [900, 40], nodeName: "div", role: "dialog", label: "Cookie settings", id: "toast" } });
	assert.deepEqual(covered, { occluded: true, occluder: { backendNodeId: 900, nodeName: "div", role: "dialog", label: "Cookie settings", id: "toast" } });
	assert.deepEqual(occlusionVerdictV1({ targetBackendNodeId: target, targetChain: [500], hit: { backendNodeId: 901 } }).occluder.nodeName, "", "缺摘要也不能编造");
	assert.throws(() => occlusionVerdictV1({ targetBackendNodeId: 0, hit: { backendNodeId: 900 } }), /target invalid/u);
	assert.throws(() => occlusionVerdictV1({ targetBackendNodeId: 500, hit: { backendNodeId: Number.NaN } }), /node invalid/u);
	assert.deepEqual(occlusionVerdictV1({ targetBackendNodeId: 500, targetChain: [500, 90], hit: { backendNodeId: 90, chain: [90, 500] } }).relation, "descendant", "祖先命中且链上包含目标时以后代关系处理");
});

test("遮挡拒绝是干净失败：说明遮挡元素、坐标与豁免方式", () => {
	const message = occlusionRefusalV1({ nodeName: "div", role: "alertdialog", label: "Accept cookies", id: "consent" }, { x: 640.4, y: 12.6 });
	assert.match(message, /occluded at \(640, 13\)/u);
	assert.match(message, /alertdialog "Accept cookies"/u);
	assert.match(message, /nothing was dispatched/u);
	assert.match(message, /force: true/u);
	assert.equal(message.includes("hunter2"), false);
	assert.match(occlusionRefusalV1({ nodeName: "iframe", id: "px-captcha" }), /iframe #px-captcha/u);
	assert.match(occlusionRefusalV1({}, undefined), /^interaction target is occluded by element/u);
});

test("禁用目标在派发前被拒绝，未知状态不算禁用", () => {
	assert.match(hitTestRefusalForTargetStateV1({ disabled: true }), /disabled/u);
	assert.equal(hitTestRefusalForTargetStateV1({ disabled: false }), undefined);
	assert.equal(hitTestRefusalForTargetStateV1({}), undefined, "读不到 disabled 是未知，不是禁用");
	assert.equal(hitTestRefusalForTargetStateV1(undefined), undefined);
});

test("hitTestPointV1 关闭 UA shadow DOM，并在 describeNode 无 parentId 时用 DOM 关系识别子元素与真遮挡", async (t) => {
	const locationParams = [];
	const button = { parentNode: null };
	const span = { parentNode: button };
	const overlay = { parentNode: null };
	let hitNode = span;
	let hitBackendId = 601;
	globalThis.chrome = {
		tabs: {},
		windows: {},
		tabGroups: {},
		downloads: {},
		debugger: {
			async sendCommand(_target, method, params) {
				if (method === "DOM.getNodeForLocation") { locationParams.push(params); return { backendNodeId: hitBackendId }; }
				if (method === "DOM.describeNode") return { node: { backendNodeId: params.backendNodeId, nodeName: hitNode === span ? "SPAN" : "DIV" } };
				if (method === "DOM.resolveNode") return { object: { objectId: params.backendNodeId === 500 ? "target-obj" : "hit-obj" } };
				if (method === "Runtime.callFunctionOn") {
					const fn = Function(`return (${params.functionDeclaration})`)();
					return { result: { value: fn.call(button, hitNode) } };
				}
				return {};
			},
		},
	};
	t.after(() => { delete globalThis.chrome; });
	const inner = await hitTestPointV1({ tabId: 1 }, { x: 10, y: 20 }, 500, () => {});
	assert.equal(locationParams[0].includeUserAgentShadowDOM, false, "必须关闭 UA shadow DOM，避免 <input> 命中内部编辑 div");
	assert.deepEqual(inner, { occluded: false, relation: "descendant" }, "describeNode 无 parentId 时仍能识别 <button><span> 为后代");
	hitNode = overlay;
	hitBackendId = 900;
	const blocked = await hitTestPointV1({ tabId: 1 }, { x: 10, y: 20 }, 500, () => {});
	assert.equal(blocked.occluded, true, "无关覆盖层仍被准确判成遮挡");
});

test("console/network 事件处理器对空 URL、data: URL 和超长 URL 不抛异常", () => {
	const tabId = 987654;
	recordConsoleEvent(tabId, "Runtime.consoleAPICalled", {
		type: "log",
		args: [{ type: "string", value: "eval-ping" }],
		stackTrace: { callFrames: [{ functionName: "", url: "", lineNumber: 0 }] },
	});
	recordConsoleEvent(tabId, "Runtime.consoleAPICalled", {
		type: "log",
		args: [{ type: "string", value: "ext-ping" }],
		stackTrace: { callFrames: [{ functionName: "fn", url: "chrome-extension://abc/x.js", lineNumber: 1 }] },
	});
	recordNetworkEvent(tabId, "Network.requestWillBeSent", {
		requestId: "r-data",
		request: { url: "data:image/png;base64,AAAA", method: "GET" },
		type: "Image",
	});
	recordNetworkEvent(tabId, "Network.requestWillBeSent", {
		requestId: "r-long",
		request: { url: `https://example.test/?q=${"a".repeat(5000)}`, method: "GET" },
		type: "Fetch",
	});
	const read = consoleCapture.read(tabId, { limit: 10 });
	assert.equal(read.entries.some((entry) => entry.text === "eval-ping"), true, "匿名 eval 产生的 console.log 必须正常入缓冲");
	consoleCapture.reset(tabId);
});