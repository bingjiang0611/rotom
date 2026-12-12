/**
 * A case's own version: stable while nothing that defines the case changes, different as soon as
 * its prompt, fixture or checks do, and carried from a gate result into the committed record.
 */
import { describe, expect, it } from "vitest";
import { caseVersion, caseVersionOf } from "../src/loop/case-version.ts";
import { continuationCaseFor, type ContinuationCase } from "../src/continuation-cases.ts";
import { judgeGateCase, type GateCase } from "../src/loop/gate.ts";
import { gateRecord } from "../src/loop/records.ts";

const item = continuationCaseFor("behavior-authorized-follow-through");

describe("case version", () => {
	it("is stable for the same definition and changes with any part that decides the case", () => {
		expect(caseVersionOf(item)).toMatch(/^[0-9a-f]{12}$/u);
		expect(caseVersionOf({ ...item })).toBe(caseVersionOf(item));
		const changed = (over: Partial<ContinuationCase>) => caseVersionOf({ ...item, ...over } as ContinuationCase);
		expect(changed({ prompts: [...item.prompts, "再确认一次。"] })).not.toBe(caseVersionOf(item));
		expect(changed({ fixture: { ...item.fixture, "README.md": "changed" } })).not.toBe(caseVersionOf(item));
		expect(changed({ checks: () => ({ always: true }) })).not.toBe(caseVersionOf(item));
		expect(changed({ commands: ["node pipeline.mjs alpha"] })).not.toBe(caseVersionOf(item));
		expect(caseVersion("no-such-case")).toBeUndefined();
	});

	it("travels from the gate result into the committed record", () => {
		const gateCase: GateCase = { suite: "cases/continuation-regression.eval.ts", caseId: item.id, role: "reproduced", enableEnv: "ROTOM_EVAL_CONTINUATION", caseEnv: "ROTOM_EVAL_CONTINUATION_CASE", repeatsEnv: "ROTOM_EVAL_CONTINUATION_REPEATS", ledger: "L-2026-12-06-example", reproduction: [{ model: "qoder/dfmodel", detail: "fixture", verdict: "reproduced" }] };
		const result = judgeGateCase(gateCase, 1, "/a", undefined, { provider: "qoder", model: "dfmodel" });
		expect(result.caseVersion).toBe(caseVersionOf(item));
		const record = gateRecord({ machine: "mac1", runId: "gate-1", recordedAt: "2026-12-06T00:00:00.000Z", baseline: { commit: "a".repeat(40), productId: "p" }, candidate: { commit: "b".repeat(40), productId: "q" }, results: [result] });
		expect(record.cases[0]?.caseVersion).toBe(caseVersionOf(item));
	});
});
