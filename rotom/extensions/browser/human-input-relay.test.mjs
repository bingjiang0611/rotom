// Human-like input through the real dispatch path: the interesting part is not the curve but
// the two boundaries — off by default, and a nudged landing point that no longer hits the same
// element must fall back to the point the caller authorized.
import assert from "node:assert/strict";
import test from "node:test";
import { worker } from "./owner-fixture.mjs";

function clickFixture(t, { hitBackendNodeId = 1 } = {}) {
	return worker(t).then(({ mod, api, calls }) => {
		const send = api.debugger.sendCommand;
		const hitTests = [];
		const mouse = [];
		api.debugger.sendCommand = (target, method, parameters) => {
			if (method === "Input.dispatchMouseEvent") mouse.push(parameters);
			if (method === "Page.getLayoutMetrics") return Promise.resolve({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 }, cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } });
			if (method === "DOM.getBoxModel") return Promise.resolve({ model: { border: [100, 100, 300, 100, 300, 300, 100, 300] } });
			if (method === "DOM.getNodeForLocation") {
				hitTests.push(parameters);
				// The first hit-test is the one that authorizes the click; later ones are the
				// nudged landing point, which the caller may answer differently.
				return Promise.resolve({ backendNodeId: hitTests.length === 1 ? 1 : hitBackendNodeId });
			}
			return send(target, method, parameters);
		};
		const item = { tabId: 1, targetId: "target", documentGeneration: 1, ownership: "agent", attached: true, lastObservationNodes: [{ ref: "ax_1_1", role: "button", name: "Pay", states: [] }] };
		const run = (payload) => mod.performInteraction("docs", item, { actionId: `a${Math.random()}`, action: "click", targetRef: "ax_1_1", ...payload }, () => {});
		return { mod, api, calls, item, run, hitTests, mouse };
	});
}

test("未启用时一次点击只有一个移动和一对按下/抬起", async (t) => {
	const { mouse, run } = await clickFixture(t);
	const effect = await run({});
	assert.equal(mouse.length, 3, "默认路径不能因为新特性多出事件或延迟");
	assert.equal(effect.humanInput, undefined);
});

test("启用后走曲线路径、整数落点，并在抬起前停留", async (t) => {
	const { mouse, run } = await clickFixture(t);
	const started = Date.now();
	const result = await run({ humanInput: true });
	const elapsed = Date.now() - started;
	const effect = result.effect;
	assert.ok(effect.humanInput?.applied === true, JSON.stringify(effect));
	assert.ok(effect.humanInput.waypoints > 5, "要有可见的移动轨迹");
	assert.ok(effect.humanInput.pressHoldMs >= 60 && effect.humanInput.pressHoldMs <= 140);
	assert.equal(Number.isInteger(effect.x) && Number.isInteger(effect.y), true, "落点必须是整数 CSS 像素");
	assert.equal(mouse.length - 2, effect.humanInput.waypoints + 1, "路径点加最后一次落点移动，全部真的发出去了");
	assert.equal(mouse.filter((event) => event.type === "mouseMoved").length, effect.humanInput.waypoints + 1);
	assert.ok(elapsed >= effect.humanInput.pressHoldMs, "停留是真的等过，不是只写在回执里");
});

test("落点被邻居接管时回到原坐标，不点错元素", async (t) => {
	const { run, hitTests } = await clickFixture(t, { hitBackendNodeId: 999 });
	const result = await run({ humanInput: true });
	assert.ok(hitTests.length > 0, "偏移后的落点必须重新 hit-test");
	assert.equal(result.effect.x, 200, "邻居命中不了就回到盒子中心");
	assert.equal(result.effect.y, 200);
	assert.equal(result.effect.hitTest, "self", "原始坐标仍然按既有规则 hit-test");
});

test("普通滚动仍是一次 wheel 事件，人类模式拆成缓动多步", async (t) => {
	const { mod, mouse } = await clickFixture(t);
	const item = { tabId: 1, targetId: "target", documentGeneration: 1, ownership: "agent", attached: true, lastObservationNodes: [{ ref: "ax_1_1", role: "button", name: "List", states: [] }] };
	const scroll = (payload) => mod.performInteraction("docs", item, { actionId: `s${Math.random()}`, action: "scroll", direction: "down", amount: 600, targetRef: "ax_1_1", ...payload }, () => {});
	await scroll({});
	const wheels = () => mouse.filter((event) => event.type === "mouseWheel");
	assert.deepEqual(wheels().map((event) => event.deltaY), [600], "默认路径的滚动量不能被改写");
	mouse.length = 0;
	await scroll({ humanInput: true });
	assert.ok(wheels().length > 1, "缓动后是多次 wheel");
	assert.equal(wheels().reduce((sum, event) => sum + event.deltaY, 0), 600, "总量必须精确相等");
});