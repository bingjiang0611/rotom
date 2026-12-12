/**
 * Which models the loop may run a gate case on. The user authorized `openai-codex/gpt-6.2-astra`
 * on 2026-12-12 for gate and synthetic-case calibration only, alongside the standing
 * `qoder/dfmodel` authorization; every other model stays barred. A model authorized today does
 * not authorize a near neighbour, and a verdict on one model says nothing about another.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LOOP_MODELS, parseGateManifest, unauthorizedModels, type GateCase, type GateManifest } from "../src/loop/gate.ts";

const evalsRoot = resolve(import.meta.dirname, "..");
const checkedIn = parseGateManifest(readFileSync(resolve(evalsRoot, "loop/gate.json"), "utf8"));

const oneCase = (model?: GateCase["model"], reproduction?: GateCase["reproduction"]): GateCase => {
	const runModel = model ?? { provider: "qoder", model: "dfmodel" };
	return {
		suite: "cases/continuation-regression.eval.ts",
		caseId: "a-case",
		role: "reproduced",
		enableEnv: "ROTOM_EVAL_CONTINUATION",
		caseEnv: "ROTOM_EVAL_CONTINUATION_CASE",
		repeatsEnv: "ROTOM_EVAL_CONTINUATION_REPEATS",
		ledger: "L-2026-12-12-astra-calibration",
		...(model ? { model } : {}),
		reproduction: reproduction ?? [{ model: `${runModel.provider}/${runModel.model}`, verdict: "reproduced", detail: "detail" }],
	};
};
const manifest = (cases: GateCase[]): GateManifest => parseGateManifest(JSON.stringify({ schema: "rotom-loop-gate/v1", model: { provider: "qoder", model: "dfmodel" }, repeats: 3, cases }));

describe("model authorization", () => {
	it("allows dfmodel and exactly one astra model, not the astra family", () => {
		expect([...LOOP_MODELS]).toEqual(["qoder/dfmodel", "openai-codex/gpt-6.2-astra"]);
	});

	it("holds every checked-in case on an authorized model", () => {
		expect(unauthorizedModels(checkedIn)).toEqual([]);
	});

	it("refuses another codex model while admitting astra as a per-case override", () => {
		expect(unauthorizedModels(manifest([oneCase({ provider: "openai-codex", model: "gpt-6.1-sol" })]))).toEqual(["a-case on openai-codex/gpt-6.1-sol"]);
		expect(unauthorizedModels(manifest([oneCase({ provider: "openai-codex", model: "gpt-6-astra" })]))).toEqual(["a-case on openai-codex/gpt-6-astra"]);
		expect(unauthorizedModels(manifest([oneCase({ provider: "openai-codex", model: "gpt-6.2-astra" })]))).toEqual([]);
		expect(unauthorizedModels(manifest([oneCase()]))).toEqual([]);
	});

	it("refuses a case whose records do not cover the model it runs on", () => {
		expect(() => manifest([oneCase(undefined, [{ model: "openai-codex/gpt-6.2-astra", verdict: "reproduced", detail: "detail" }])])).toThrow(/no reproduction record for its run model qoder\/dfmodel/u);
		expect(() => manifest([oneCase({ provider: "openai-codex", model: "gpt-6.2-astra" }, [{ model: "qoder/dfmodel", verdict: "reproduced", detail: "detail" }])])).toThrow(/no reproduction record for its run model openai-codex\/gpt-6.2-astra/u);
	});

	it("accepts a case once its record names the model it runs on", () => {
		expect(manifest([oneCase({ provider: "openai-codex", model: "gpt-6.2-astra" }, [{ model: "openai-codex/gpt-6.2-astra", verdict: "reproduced", detail: "detail" }])]).cases).toHaveLength(1);
		expect(checkedIn.cases.every((item) => (item.reproduction ?? []).some((record) => record.model === `${(item.model ?? checkedIn.model).provider}/${(item.model ?? checkedIn.model).model}`))).toBe(true);
	});
});