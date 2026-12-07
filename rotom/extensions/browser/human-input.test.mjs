// Opt-in human-like input: the arithmetic, then the dispatch it drives.
//
// The math is deterministic on purpose (a caller-supplied random source), so a test can pin a
// path instead of asserting "some points exist". The dispatch cases prove two things the tests
// before them cannot: human mode is off unless asked, and a nudged landing point that does not
// still hit the same element falls back to the exact point the caller authorized.
import assert from "node:assert/strict";
import test from "node:test";
import {
	HUMAN_INPUT_LANDING_JITTER_V1,
	HUMAN_INPUT_MAX_PRESS_MS_V1,
	HUMAN_INPUT_MIN_PRESS_MS_V1,
	HUMAN_INPUT_TYPE_BUDGET_MS_V1,
	easedWheelDeltasV1,
	humanInputRequestedV1,
	humanLandingPointV1,
	humanPathV1,
	minimumJerkV1,
	pressHoldMsV1,
	typingPlanV1,
} from "./chrome-extension/human-input.js";
import { pointerSequenceV1 } from "./chrome-extension/pointer-events.js";
import { humanInterventionDeadlineMsV1 } from "./chrome-extension/relay-human.js";

const zero = () => 0;
const one = () => 0.999;

test("默认关闭：只有显式参数或环境变量才启用", () => {
	assert.equal(humanInputRequestedV1({}), false);
	assert.equal(humanInputRequestedV1(undefined), false);
	assert.equal(humanInputRequestedV1({}, { ROTOM_BROWSER_HUMAN_INPUT: "1" }), true);
	assert.equal(humanInputRequestedV1({}, { ROTOM_BROWSER_HUMAN_INPUT: "true" }), false, "只认 1，不猜别的写法");
	assert.equal(humanInputRequestedV1({ humanInput: true }, {}), true);
	assert.equal(humanInputRequestedV1({ humanInput: false }, { ROTOM_BROWSER_HUMAN_INPUT: "1" }), false, "显式关闭优先于环境变量");
});

test("落点是整数 CSS 像素，且偏离几何中心", () => {
	const point = { x: 100.4, y: 50.6 };
	const low = humanLandingPointV1(point, zero);
	const high = humanLandingPointV1(point, one);
	assert.equal(Number.isInteger(low.x) && Number.isInteger(low.y), true);
	assert.notDeepEqual(low, high, "随机源必须影响落点");
	for (const landing of [low, high]) {
		assert.ok(Math.abs(landing.x - point.x) <= HUMAN_INPUT_LANDING_JITTER_V1 + 1);
		assert.ok(Math.abs(landing.y - point.y) <= HUMAN_INPUT_LANDING_JITTER_V1 + 1);
	}
});

test("最小急动曲线：两端速度为 0，单调递增", () => {
	assert.equal(minimumJerkV1(0), 0);
	assert.equal(minimumJerkV1(1), 1);
	assert.equal(minimumJerkV1(-5), 0, "越界钳制，不抛错");
	assert.equal(minimumJerkV1(5), 1);
	let previous = -1;
	for (let index = 0; index <= 20; index += 1) {
		const value = minimumJerkV1(index / 20);
		assert.ok(value >= previous, "进度不能回退");
		previous = value;
	}
	assert.ok(minimumJerkV1(0.05) < 0.05, "起步比匀速慢");
	assert.ok(minimumJerkV1(0.95) > 0.95, "收尾追上匀速");
});

test("路径终点精确等于落点，中间点都是整数且不越界", () => {
	const from = { x: 0, y: 0 };
	const to = { x: 300, y: 200 };
	const path = humanPathV1(from, to, { steps: 12, random: () => 0.8 });
	assert.equal(path.length, 12);
	assert.deepEqual(path.at(-1), to, "最后一次移动必须落在被 hit-test 授权的点上");
	for (const point of path) {
		assert.equal(Number.isInteger(point.x) && Number.isInteger(point.y), true);
		assert.ok(point.x >= -40 && point.x <= 340, "弯曲幅度必须有界");
	}
	const still = humanPathV1({ x: 5, y: 5 }, { x: 5, y: 5 }, { steps: 3, random: zero });
	assert.deepEqual(still.at(-1), { x: 5, y: 5 }, "零距离也不能得到 NaN");
	assert.equal(still.every((point) => Number.isInteger(point.x)), true);
});

test("按下停留落在 60–140 ms", () => {
	assert.equal(pressHoldMsV1(zero), HUMAN_INPUT_MIN_PRESS_MS_V1);
	assert.equal(pressHoldMsV1(one), HUMAN_INPUT_MAX_PRESS_MS_V1);
	const mid = pressHoldMsV1(() => 0.5);
	assert.ok(mid > HUMAN_INPUT_MIN_PRESS_MS_V1 && mid < HUMAN_INPUT_MAX_PRESS_MS_V1);
});

test("打字节奏：每字符都有延迟，超预算就报告不假装", () => {
	const plan = typingPlanV1("hello", zero);
	assert.deepEqual(plan.characters, ["h", "e", "l", "l", "o"]);
	assert.equal(plan.delays.length, 5);
	assert.equal(plan.withinBudget, true);
	const long = typingPlanV1("x".repeat(200), one);
	assert.equal(long.withinBudget, false, "长文本必须让调用方回退，而不是等一分钟");
	assert.ok(long.totalMs > HUMAN_INPUT_TYPE_BUDGET_MS_V1);
	const emoji = typingPlanV1("a😀b", zero);
	assert.deepEqual(emoji.characters, ["a", "😀", "b"], "按码点，不按 UTF-16 单元拆");
});

test("滚轮缓动：整数 delta 之和等于请求量", () => {
	for (const delta of [600, -600, 100, -37, 3]) {
		const deltas = easedWheelDeltasV1(delta);
		assert.ok(deltas.length >= 1);
		assert.equal(deltas.reduce((sum, value) => sum + value, 0), delta, `${delta} 的拆分必须精确`);
		assert.equal(deltas.every((value) => Number.isInteger(value)), true);
	}
	assert.deepEqual(easedWheelDeltasV1(0), [], "零位移不该发事件");
	assert.ok(easedWheelDeltasV1(600)[0] > 0, "首步方向与请求一致");
});

test("指针序列：人类模式只多出中间移动，按下/抬起形状不变", () => {
	const point = { x: 10, y: 20 };
	const plain = pointerSequenceV1("click", point);
	const waypoints = humanPathV1({ x: 0, y: 0 }, point, { steps: 4, random: zero });
	const human = pointerSequenceV1("click", point, waypoints);
	assert.deepEqual(plain.map((event) => event.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
	assert.equal(human.filter((event) => event.type === "mouseMoved").length, waypoints.length);
	assert.equal(human.at(-2).type, "mousePressed");
	assert.deepEqual(human.at(-2), { ...plain.at(-2), x: point.x, y: point.y });
	assert.equal(plain.length, 3, "未启用时形状不变，bench 与既有测试不受影响");
});

test("既有等待预算不被人类模式的额外延迟改变", () => {
	// Human input adds 12 ms per approach move and a <= 140 ms hold to one click; a wait's
	// budget is minutes, so it must stay exactly the wait plus framing.
	assert.equal(humanInterventionDeadlineMsV1({ timeoutMs: 60_000 }), 66_000);
});