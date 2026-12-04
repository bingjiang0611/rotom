// Dual-driver fuzz smoke for the four pure guard/parse chains near the tool boundary.
//
// Default budget keeps this under three seconds. ROTOM_FUZZ_ITERS=20000 raises each
// target to a deep run; the seed corpus is replayed either way.
//
// The deep-run seeds below are the inputs that once found a defect, so they stay
// checked in: a narrowed guard breaks the seed before it reaches the PRNG driver.

import assert from "node:assert/strict";
import test from "node:test";
import { fuzzIterationsV1, runFuzzTargetV1 } from "./fuzz-harness.mjs";
import { uploadGuardFuzzTarget, uploadRequestFuzzTarget } from "./fuzz-upload-guard.mjs";
import { leasePolicyFuzzTarget, policyDecisionFuzzTarget } from "./fuzz-browser-lease.mjs";
import { batchArgsFuzzTarget, interactArgsFuzzTarget } from "./fuzz-interact-args.mjs";

const iterations = fuzzIterationsV1();

/** Print the realized budget: a deep run must show its own iteration count. */
function report({ name, seeds, generated, seed }) {
	console.log(`  · ${name}: seeds=${seeds} generated=${generated} prng=0x${seed.toString(16)}`);
}

test("fuzz：upload-guard 的路径判定永不抛异常，且只接受普通文件", async () => {
	const result = await runFuzzTargetV1(uploadGuardFuzzTarget, { iterations });
	report(result);
	assert.ok(result.generated >= 1);
});

test("fuzz：upload 请求层面的数量、重复与 allowUpload 规则", async () => {
	report(await runFuzzTargetV1(uploadRequestFuzzTarget, { iterations }));
});

test("fuzz：lease/scope 与 policy 的 origin、capability 与过期边界", async () => {
	report(await runFuzzTargetV1(leasePolicyFuzzTarget, { iterations }));
	report(await runFuzzTargetV1(policyDecisionFuzzTarget, { iterations }));
});

test("fuzz：keypress 白名单、modifier 组合与坐标参数", async () => {
	report(await runFuzzTargetV1(interactArgsFuzzTarget, { iterations }));
});

test("fuzz：批量 actions 的步数、互斥与步骤字段", async () => {
	report(await runFuzzTargetV1(batchArgsFuzzTarget, { iterations }));
});