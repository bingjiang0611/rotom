// Fuzz target: browser_interact/keypress whitelist + batch `actions` arguments.
//
// Two arms again, both pure argument handling. `executeBrowserInteractionV1` is the real
// tool boundary: its argument checks all run before `bindSession`, so a stub runtime whose
// `bindSession` throws a sentinel tells us "this call reached the relay", which is exactly
// the fail-closed line. `parseBatchActionsV1` is the batch splitter used by the tool.

import { executeBrowserInteractionV1 } from "./interact-execute.ts";
import { MAX_BATCH_STEPS_V1, parseBatchActionsV1 } from "./batch-actions.ts";
import { normalizeInteractionModifiers } from "./tool-results.ts";
import { BROWSER_INTERACTION_KEYS_V1, BROWSER_INTERACTION_MODIFIERS_V1 } from "./browser-relay.ts";

/** Thrown by the stub runtime when a call got past every local argument check. */
class ValidationPassed extends Error {
	constructor() { super("fuzz:validation-passed"); this.name = "ValidationPassed"; }
}

function stubRuntime() {
	const reachedRelay = () => { throw new ValidationPassed(); };
	return {
		browserRouteActive: false,
		bindSession: async () => { throw new ValidationPassed(); },
		client: reachedRelay,
		readTabs: reachedRelay,
		publishLeaseScope: reachedRelay,
		leaseDenial: reachedRelay,
		policyDenial: reachedRelay,
		confirmSensitive: reachedRelay,
		leaseAllowsDownload: reachedRelay,
		policyAuthorizedOrigins: new Set(),
		makeSnapshotPage: reachedRelay,
		textBaselines: new Map(),
	};
}

const stubPi = { appendEntry: () => undefined };
const stubContext = {};

const ALLOWED_KEYS = new Set(BROWSER_INTERACTION_KEYS_V1);
const ALLOWED_MODIFIERS = new Set(BROWSER_INTERACTION_MODIFIERS_V1);
const JUNK_KEYS = ["", "Shift", "Control", "Alt", "Meta", "F13", "F0", "Enter\x00", "enter", "ARROWLEFT", "Button1", "\ud800", 1, null, {}, ["Enter"]];
const JUNK_MODIFIERS = [["shift"], ["SHIFT"], ["Shift", "Shift"], ["Shift", ""], "Shift", 1, null, {}, ["Shift", "Hyper"], [...BROWSER_INTERACTION_MODIFIERS_V1, "Shift"]];
const JUNK_COORDINATES = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 100001, "10", null, {}, true];

function pick(rng, list) {
	return list[Math.floor(rng() * list.length) % list.length];
}

function validKey(rng) {
	return BROWSER_INTERACTION_KEYS_V1[Math.floor(rng() * BROWSER_INTERACTION_KEYS_V1.length)];
}

function validModifiers(rng) {
	const count = Math.floor(rng() * 5);
	const unique = [...new Set(Array.from({ length: count }, () => pick(rng, BROWSER_INTERACTION_MODIFIERS_V1)))];
	return unique;
}

/** One structured case: params plus "must be refused" or "may reach the relay". */
function generateCase(rng) {
	const roll = Math.floor(rng() * 14);
	if (roll === 0) return { label: "keypress-valid", params: { operation: "execute", action: "keypress", key: validKey(rng), targetRef: "ax_r_1_1", modifiers: validModifiers(rng) }, refuse: false };
	if (roll === 1) return { label: "keypress-junk-key", params: { operation: "execute", action: "keypress", key: pick(rng, JUNK_KEYS), targetRef: "ax_r_1_1" }, refuse: true };
	if (roll === 2) return { label: "keypress-junk-modifiers", params: { operation: "execute", action: "keypress", key: validKey(rng), targetRef: "ax_r_1_1", modifiers: pick(rng, JUNK_MODIFIERS) }, refuse: true };
	if (roll === 3) return { label: "keypress-extra-field", params: { operation: "execute", action: "keypress", key: validKey(rng), targetRef: "ax_r_1_1", [pick(rng, ["text", "replace", "option", "direction", "amount"])]: pick(rng, ["x", true, 5, "up"]) }, refuse: true };
	if (roll === 4) return { label: "click-ref-and-coords", params: { operation: "execute", action: "click", targetRef: "ax_r_1_1", x: 10, y: 10, observationEpoch: 3 }, refuse: true };
	if (roll === 5) return { label: "click-half-coords", params: { operation: "execute", action: "click", x: pick(rng, [10, Number.NaN, "10"]), observationEpoch: 3 }, refuse: true };
	if (roll === 6) return { label: "click-junk-coords", params: { operation: "execute", action: "click", x: pick(rng, JUNK_COORDINATES), y: pick(rng, JUNK_COORDINATES), observationEpoch: pick(rng, [1, 0, -1, "1", Number.NaN]) }, refuse: true };
	if (roll === 7) return { label: "click-valid-coords", params: { operation: "execute", action: "click", x: 12.5, y: 0, observationEpoch: 4 }, refuse: false };
	if (roll === 8) return { label: "expect-without-ref", params: { operation: "execute", action: "click", x: 10, y: 10, observationEpoch: 2, expect: "checked=true" }, refuse: true };
	if (roll === 9) return { label: "expect-junk-syntax", params: { operation: "execute", action: "click", targetRef: "ax_r_1_1", expect: pick(rng, ["checked", "checked=1", "", "value", "value=", "checked=true=true", 1, null]) }, refuse: true };
	if (roll === 10) return { label: "unknown-action", params: { operation: "execute", action: pick(rng, ["", "tap", "KEYS", null, 1]) }, refuse: true };
	if (roll === 11) return { label: "unknown-operation", params: { operation: pick(rng, ["", "Execute", "execute ", null]), action: "click", targetRef: "ax_r_1_1" }, refuse: true };
	if (roll === 12) return { label: "modifiers-on-click", params: { operation: "execute", action: "click", targetRef: "ax_r_1_1", modifiers: validModifiers(rng) }, refuse: true };
	return { label: "keypress-without-ref", params: { operation: "execute", action: "keypress", key: validKey(rng) }, refuse: true };
}

export const interactArgsFuzzTarget = {
	name: "browser-interact/keypress",
	seeds: [
		{ label: "keypress-valid", params: { operation: "execute", action: "keypress", key: "Enter", targetRef: "ax_r_1_1", modifiers: ["Shift"] }, refuse: false },
		{ label: "keypress-non-whitelist", params: { operation: "execute", action: "keypress", key: "Shift", targetRef: "ax_r_1_1" }, refuse: true },
		{ label: "keypress-modifier-as-key", params: { operation: "execute", action: "keypress", key: "Control", targetRef: "ax_r_1_1" }, refuse: true },
		{ label: "keypress-modifier-case", params: { operation: "execute", action: "keypress", key: "a", targetRef: "ax_r_1_1", modifiers: ["shift"] }, refuse: true },
		{ label: "keypress-modifier-duplicate", params: { operation: "execute", action: "keypress", key: "a", targetRef: "ax_r_1_1", modifiers: ["Shift", "Shift"] }, refuse: true },
		{ label: "keypress-modifier-string", params: { operation: "execute", action: "keypress", key: "a", targetRef: "ax_r_1_1", modifiers: "Shift" }, refuse: true },
		{ label: "keypress-five-modifiers", params: { operation: "execute", action: "keypress", key: "a", targetRef: "ax_r_1_1", modifiers: ["Shift", "Control", "Alt", "Meta", "Shift"] }, refuse: true },
		{ label: "keypress-chord-types", params: { operation: "execute", action: "keypress", key: "a", targetRef: "ax_r_1_1", text: "abc" }, refuse: true },
		{ label: "click-ref-and-coords", params: { operation: "execute", action: "click", targetRef: "ax_r_1_1", x: 1, y: 1, observationEpoch: 1 }, refuse: true },
		{ label: "click-nan", params: { operation: "execute", action: "click", x: Number.NaN, y: 1, observationEpoch: 1 }, refuse: true },
		{ label: "click-infinity", params: { operation: "execute", action: "click", x: 1, y: Number.POSITIVE_INFINITY, observationEpoch: 1 }, refuse: true },
		{ label: "click-negative", params: { operation: "execute", action: "click", x: -1, y: 1, observationEpoch: 1 }, refuse: true },
		{ label: "expect-without-ref", params: { operation: "execute", action: "click", x: 1, y: 1, observationEpoch: 1, expect: "checked=true" }, refuse: true },
		{ label: "upload-no-paths", params: { operation: "execute", action: "upload", targetRef: "ax_r_1_1" }, refuse: true },
	],
	generate: generateCase,
	async check(input) {
		const runtime = stubRuntime();
		let reachedRelay = false;
		try {
			await executeBrowserInteractionV1(stubPi, runtime, "tool-call-1", input.params, undefined, stubContext);
			// Resolving would mean the call settled without a relay: no action can do that.
			throw new Error(`${input.label}: 未拒绝也未派发（返回了值）`);
		}
		catch (error) {
			if (error instanceof ValidationPassed) reachedRelay = true;
			else if (!(error instanceof Error)) throw new Error(`${input.label}: 抛出的不是 Error`);
			else if (/Cannot read|Cannot convert|is not a function|Cannot create/u.test(error.message)) throw new Error(`${input.label}: 内部崩溃：${error.message}`);
		}
		if (runtime.browserRouteActive !== true) throw new Error(`${input.label}: runtime 路由状态未改变`);
		if (input.refuse && reachedRelay) throw new Error(`${input.label}: 非法参数越过了本地校验`);
		if (!input.refuse && !reachedRelay) throw new Error(`${input.label}: 合法参数被本地校验拒绝`);
	},
};

const STEP_FIELDS = ["action", "targetRef", "key", "modifiers", "x", "y", "observationEpoch", "text", "expect", "direction", "amount", "option"];

function generateStep(rng) {
	if (rng() < 0.1) return pick(rng, [null, undefined, "click", 1, []]);
	const step = { action: pick(rng, ["click", "type", "keypress", "scroll", "select", "press"]) };
	const extra = Math.floor(rng() * 3);
	for (let index = 0; index < extra; index += 1) {
		step[pick(rng, [...STEP_FIELDS, "operation", "tabName", "actions", "unknownField"])] = pick(rng, ["v", 1, null, true, ["a"], { nested: 1 }]);
	}
	return step;
}

export const batchArgsFuzzTarget = {
	name: "browser-interact/batch",
	seeds: [
		{ params: { operation: "execute", actions: [{ action: "click", targetRef: "ax_r_1_1" }] } },
		{ params: { operation: "execute", action: "click", actions: [{ action: "click" }] } },
		{ params: { operation: "execute", actions: [] } },
		{ params: { operation: "execute", actions: "click" } },
		{ params: { operation: "execute", actions: Array.from({ length: MAX_BATCH_STEPS_V1 + 1 }, () => ({ action: "click" })) } },
		{ params: { operation: "snapshot", actions: [{ action: "click" }] } },
		{ params: { operation: "execute", actions: [null] } },
		{ params: { operation: "execute", actions: [{ action: "click", operation: "execute" }] } },
		{ params: { operation: "execute", actions: [{ targetRef: "ax_r_1_1" }] } },
		{ params: { operation: "execute", actions: [{ action: "click" }] } },
	],
	generate(rng) {
		const roll = rng();
		if (roll < 0.1) return { params: { operation: "execute", actions: Array.from({ length: Math.floor(rng() * (MAX_BATCH_STEPS_V1 + 4)) }, () => generateStep(rng)) } };
		const params = { operation: pick(rng, ["execute", "execute", "execute", "snapshot", ""]), actions: Array.from({ length: 1 + Math.floor(rng() * 3) }, () => generateStep(rng)) };
		if (rng() < 0.3) params.action = pick(rng, ["click", "keypress", null, 1]);
		if (rng() < 0.2) params.tabName = pick(rng, ["main", 1, null]);
		return { params };
	},
	check(input) {
		const params = input.params;
		let batch;
		try {
			batch = parseBatchActionsV1(params);
		}
		catch (error) {
			if (!(error instanceof Error) || typeof error.message !== "string" || error.message.length === 0) throw new Error("batch 拒绝不是结构化 Error");
			if (/Cannot read|Cannot convert|is not a function/u.test(error.message)) throw new Error(`batch 内部崩溃：${error.message}`);
			return;
		}
		if (batch === undefined) {
			if (params.actions !== undefined) throw new Error("携带 actions 却按单动作处理");
			if (params.action === undefined) throw new Error("没有 action 也没有 actions 却被接受");
			return;
		}
		if (!Array.isArray(params.actions)) throw new Error("非数组 actions 被接受");
		if (params.actions.length === 0 || params.actions.length > MAX_BATCH_STEPS_V1) throw new Error("步数越界被接受");
		if (params.action !== undefined) throw new Error("action 与 actions 同时存在却被接受");
		if (params.operation !== "execute") throw new Error("非 execute operation 被接受");
		if (batch.steps.length !== params.actions.length) throw new Error("拆出的步骤数与 actions 不符");
		for (const [index, step] of params.actions.entries()) {
			if (step === null || typeof step !== "object" || Array.isArray(step)) throw new Error(`非对象步骤 ${index} 被接受`);
			for (const key of Object.keys(step)) if (!STEP_FIELDS.includes(key)) throw new Error(`未知步骤字段 ${key} 被接受`);
			if (step.action === undefined) throw new Error(`缺少 action 的步骤 ${index} 被接受`);
		}
	},
};