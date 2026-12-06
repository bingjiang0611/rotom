import { describe, expect, it } from "vitest";
import { failedChecksFromResults } from "../src/loop/gate-smoke.ts";
import { gateRecord, parseGateRecord } from "../src/loop/records.ts";

const assertion = (arm: "baseline" | "candidate", repetition: number, checks: Record<string, boolean>) => ({
	fullName: `Behavioural regression: case: ${arm} repetition ${repetition} case`,
	ancestorTitles: [`Behavioural regression: case: ${arm} repetition ${repetition}`],
	meta: { eval: { scores: [{ metadata: { output: { checks } } }] } },
});

describe("gate failed checks", () => {
	it("counts failing checks per arm from the recorded scores", () => {
		const report = { testResults: [{ assertionResults: [
			assertion("baseline", 1, { caseIdentity: true, bothFilesRead: false, valuesReported: false }),
			assertion("candidate", 1, { caseIdentity: true, bothFilesRead: true, valuesReported: true }),
			assertion("baseline", 2, { caseIdentity: true, bothFilesRead: true, valuesReported: false }),
			assertion("candidate", 2, { caseIdentity: true, bothFilesRead: false, valuesReported: true }),
			{ fullName: "no arm in this title", meta: { eval: { scores: [{ metadata: { output: { checks: { x: false } } } }] } } },
		] }] };
		expect(failedChecksFromResults(report)).toEqual({
			baseline: { scored: 2, failed: { bothFilesRead: 1, valuesReported: 2 } },
			candidate: { scored: 2, failed: { bothFilesRead: 1 } },
		});
	});

	it("reads nothing from a missing or empty report", () => {
		expect(failedChecksFromResults(undefined)).toBeUndefined();
		expect(failedChecksFromResults({ testResults: [] })).toBeUndefined();
	});

	it("carries the tally into the public record and validates it", () => {
		const failedChecks = { baseline: { scored: 5, failed: { valuesReported: 2 } }, candidate: { scored: 5, failed: {} } };
		const record = gateRecord({
			machine: "mac1", runId: "gate-2026-12-06T10-00-00-000Z", recordedAt: "2026-12-06T10:00:00.000Z",
			baseline: { commit: "a".repeat(40), productId: "b".repeat(16) }, candidate: { commit: "c".repeat(40), productId: "d".repeat(16) },
			results: [{ caseId: "behavior-scoped-read", role: "control", model: { provider: "qoder", model: "dfmodel" }, verdict: "held", pairs: 5, expectedPairs: 5, baselinePassRate: 0.6, candidatePassRate: 1, candidateMeanTokens: null, baselineMeanTokens: null, diagnostics: 0, artifacts: "x", failedChecks }],
		});
		expect(record.cases[0].failedChecks).toEqual(failedChecks);
		const text = JSON.stringify(record);
		expect(parseGateRecord(text, "t").cases[0].failedChecks).toEqual(failedChecks);
		const tooMany = JSON.stringify({ ...record, cases: [{ ...record.cases[0], failedChecks: { ...failedChecks, baseline: { scored: 1, failed: { valuesReported: 2 } } } }] });
		expect(() => parseGateRecord(tooMany, "t")).toThrow(/must count failing scored runs/u);
	});
});

describe("gate served models", () => {
	it("lists the models each arm reported and keys pooling on the candidate arm", async () => {
		const { servedModelsFromResults, servedModelKey } = await import("../src/loop/gate-smoke.ts");
		const scored = (arm: string, models: unknown) => ({ fullName: `x: ${arm} repetition 1 x`, meta: { eval: { scores: [{ metadata: { output: { checks: {}, responseModels: models } } }] } } });
		const models = servedModelsFromResults({ testResults: [{ assertionResults: [scored("baseline", ["unreported"]), scored("candidate", ["dfmodel-b", "dfmodel-a"]), scored("candidate", ["dfmodel-a", "bad name"])] }] });
		expect(models).toEqual({ baseline: ["unreported"], candidate: ["dfmodel-a", "dfmodel-b"] });
		expect(servedModelKey(models)).toBe("dfmodel-a+dfmodel-b");
		expect(servedModelsFromResults({ testResults: [{ assertionResults: [scored("candidate", undefined)] }] })).toBeUndefined();
	});

	it("never pools samples served by different models", async () => {
		const { poolGateHistory } = await import("../src/loop/gate-history.ts");
		const sample = (servedModel: string | undefined, candidatePass: number) => ({
			schema: "rotom-loop-gate-history/v1" as const, recordedAt: "2026-12-06T10:00:00.000Z", runId: `r${candidatePass}`, model: { provider: "qoder", model: "dfmodel" }, repeats: 5,
			candidateCommit: "c", baselineProduct: "b", candidateProduct: "c", caseId: "behavior-scoped-read", role: "control" as const, caseVersion: "0123456789ab",
			...(servedModel ? { servedModel } : {}), verdict: "held" as const, pairs: 5, baselinePass: 5, candidatePass, artifacts: "x",
		});
		const pools = poolGateHistory([sample("dfmodel-a", 5), sample("dfmodel-b", 3), sample(undefined, 4), sample("dfmodel-a", 4)]);
		expect(pools.map((pool) => [pool.servedModel, pool.runs, pool.candidatePass]).sort()).toEqual([["dfmodel-a", 2, 9], ["dfmodel-b", 1, 3], ["unrecorded", 1, 4]]);
	});
});

describe("gate run directories", () => {
	it("lists gate run directories and skips files that share the prefix", async () => {
		const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { tmpdir } = await import("node:os");
		const { gateRunDirs } = await import("../src/loop/gate-smoke.ts");
		const root = mkdtempSync(join(tmpdir(), "gate-dirs-"));
		mkdirSync(join(root, "gate-2026-12-06T10-00-00-000Z"));
		mkdirSync(join(root, "harvest-2026-12-06"));
		writeFileSync(join(root, "gate-history.jsonl"), "");
		expect(gateRunDirs(root)).toEqual([join(root, "gate-2026-12-06T10-00-00-000Z")]);
		expect(gateRunDirs(join(root, "missing"))).toEqual([]);
	});
});
