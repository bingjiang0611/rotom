/**
 * The case catalog: the registry must agree with the case sources and the gate manifest, and
 * the report must take gate stages from the manifest and samples from the loop's model only.
 * No model and no network.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCatalog, checkCatalog, clusteredPassRate, parseCatalog, passHatK, readCatalog, renderCatalog, scanCaseIds, type Catalog } from "../src/loop/catalog.ts";
import { parseGateManifest, type GateCase } from "../src/loop/gate.ts";
import { caseStructures, staticStructure } from "../src/loop/catalog-structure.ts";
import type { GateRecord } from "../src/loop/records.ts";

const evalsRoot = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(evalsRoot, path), "utf8");

const gateCase = (caseId: string, extra: Partial<GateCase> = {}): GateCase => ({
	suite: "cases/demo.eval.ts",
	caseId,
	role: "reproduced",
	reproduction: [{ model: "qoder/dfmodel", detail: "fixture", verdict: "reproduced" }],
	enableEnv: "ROTOM_EVAL_CONTINUATION",
	caseEnv: "ROTOM_EVAL_CONTINUATION_CASE",
	repeatsEnv: "ROTOM_EVAL_CONTINUATION_REPEATS",
	ledger: "L-2026-11-30-example",
	...extra,
});
const manifest = (cases: GateCase[], replays: { id: string; kind: "replay"; mechanism: string }[] = []) =>
	parseGateManifest(JSON.stringify({ schema: "rotom-loop-gate/v1", model: { provider: "qoder", model: "dfmodel" }, repeats: 3, cases, ...(replays.length > 0 ? { replays } : {}) }));

const catalog = (cases: Catalog["cases"], replays: Catalog["replays"] = []): Catalog => parseCatalog(JSON.stringify({
	schema: "rotom-loop-catalog/v1",
	targets: { climbProven: 3, keepMax: 10, holdoutPerClimb: 1 },
	families: { authorization: { name: "授权与续跑", about: "做完授权的事" }, tools: { name: "工具使用", about: "用对工具" }, verification: { name: "验证与证据", about: "用对证据" } },
	suites: [{ id: "demo", family: "authorization", sources: ["src/demo.ts"], loop: true, notCases: ["s-1"] }, { id: "other", family: "tools", sources: ["cases/other.eval.ts"] }],
	cases,
	replays,
}));

const sources: Record<string, string> = {
	"src/demo.ts": `const a = { id: "climb-case" }; const b = { id: "keep-case" }; const c = { id: "spare-case" }; const fixture = { id: "s-1" };`,
	"cases/other.eval.ts": `task("tool-case", {});`,
};

describe("loop catalog", () => {
	it("agrees with the checked-in case sources and gate manifest", () => {
		const registry = readCatalog(resolve(evalsRoot, "loop/catalog"));
		expect(checkCatalog(registry, parseGateManifest(read("loop/gate.json")), read)).toEqual([]);
	});

	it("scans id fields and task builders, each id once", () => {
		expect(scanCaseIds(`{ id: "a-1" } { id: "a-1" } task("b-2", x) { provider, id: model } scenario: { id: "c" }`)).toEqual(["a-1", "b-2", "c"]);
	});

	it("names every disagreement between the registry, the code and the manifest", () => {
		const registry = catalog([
			{ suite: "demo", id: "climb-case", title: "爬坡", scenario: "情境", pass: "通过条件", status: "untested" },
			{ suite: "demo", id: "spare-case", title: "备用", scenario: "情境", pass: "通过条件" },
			{ suite: "demo", id: "gone-case", title: "已删", scenario: "情境", pass: "通过条件", status: "untested" },
		], [{ id: "replay-unregistered", title: "回放", scenario: "情境", pass: "通过条件", family: "verification", status: "not-reproduced" }]);
		const problems = checkCatalog(registry, manifest([gateCase("climb-case"), gateCase("keep-case", { role: "control" })], [{ id: "replay-known", kind: "replay", mechanism: "m" }]), (path) => sources[path]!);
		expect(problems).toEqual([
			"demo/keep-case is in the code but not in the catalog",
			"demo/gone-case is in the catalog but not in the code",
			"other/tool-case is in the code but not in the catalog",
			"gate case keep-case is not in the catalog under demo",
			"demo/climb-case is a gate case; its stage comes from gate.json, so the catalog must not state a status",
			"demo/spare-case needs a status",
			"replay replay-unregistered is not registered in gate.json",
			"gate.json replay replay-known is not in the catalog",
		]);
	});

	it("refuses an unknown status, family or suite, and a case without its plain-words scenario", () => {
		expect(() => catalog([{ suite: "demo", id: "x", title: "t", scenario: "情境", pass: "通过条件", status: "done" as never }])).toThrow(/unknown status done/u);
		expect(() => catalog([{ suite: "demo", id: "x", title: "t", scenario: "情境", pass: "通过条件", family: "misc", status: "untested" }])).toThrow(/unknown family misc/u);
		expect(() => catalog([{ suite: "nowhere", id: "x", title: "t", scenario: "情境", pass: "通过条件", status: "untested" }])).toThrow(/unknown suite nowhere/u);
		expect(() => catalog([{ suite: "demo", id: "x", title: "t", scenario: "", pass: "通过条件", status: "untested" }])).toThrow(/needs a scenario and a pass rule/u);
	});

	it("takes gate stages from the manifest and counts samples on the loop's model only", () => {
		const registry = catalog([
			{ suite: "demo", id: "climb-case", title: "爬坡", scenario: "情境", pass: "通过条件" },
			{ suite: "demo", id: "keep-case", title: "保持", scenario: "情境", pass: "通过条件" },
			{ suite: "demo", id: "variant-case", title: "留出", scenario: "情境", pass: "通过条件", origin: "variant" },
			{ suite: "demo", id: "spare-case", title: "备用", scenario: "情境", pass: "通过条件", status: "not-reproduced", evidence: "基线 3/3 通过", source: "L-2026-11-30-spare" },
			{ suite: "other", id: "tool-case", title: "工具", scenario: "情境", pass: "通过条件", status: "untested" },
		]);
		const gate = manifest([
			gateCase("climb-case", { reproduction: [{ model: "qoder/dfmodel", verdict: "reproduced", detail: "2/3" }] }),
			gateCase("keep-case", { role: "control" }),
			gateCase("variant-case", { split: "holdout", variantOf: "climb-case", reproduction: [{ model: "qoder/dfmodel", verdict: "flaky-candidate", detail: "1/3" }] }),
		]);
		const sample = (caseId: string, model: string, baselinePass: number, candidatePass: number) => ({ caseId, role: "reproduced" as const, model, verdict: "held" as const, pairs: 3, expectedPairs: 3, baselinePass, candidatePass });
		const records: GateRecord[] = [
			{ schema: "rotom-loop-gate-record/v1", machine: "mac1", runId: "gate-1", recordedAt: "2026-11-25T01:00:00.000Z", baseline: { commit: "a", productId: "p" }, candidate: { commit: "b", productId: "q" }, cases: [sample("climb-case", "qoder/dfmodel", 1, 3), sample("climb-case", "openai-codex/gpt-6.1-sol", 3, 3)] },
			{ schema: "rotom-loop-gate-record/v1", machine: "mac3", runId: "gate-2", recordedAt: "2026-11-26T01:00:00.000Z", baseline: { commit: "a", productId: "p" }, candidate: { commit: "b", productId: "q" }, cases: [sample("climb-case", "qoder/dfmodel", 0, 2), sample("keep-case", "qoder/dfmodel", 3, 3)] },
		];
		const ledger = [{ title: "spare-case recheck", measurement: "", result: "not spare-case-variant" }] as never;
		const report = buildCatalog({ catalog: registry, manifest: gate, records, ledger, now: new Date("2026-11-30T00:00:00Z") });
		const row = (id: string) => report.rows.find((item) => item.id === id)!;
		expect(row("climb-case")).toMatchObject({ stage: "climb", inGate: true, discriminating: true, runs: 2, pairs: 6, baselineFail: 5, candidateFail: 1, lastRun: "2026-11-26", machines: "mac1 mac3", source: "L-2026-11-30-example" });
		expect(row("keep-case")).toMatchObject({ stage: "keep", runs: 1, baselineFail: 0 });
		expect(row("variant-case")).toMatchObject({ stage: "holdout", discriminating: false, variantOf: "climb-case", origin: "variant", runs: 0, lastRun: null });
		expect(row("spare-case")).toMatchObject({ stage: "not-reproduced", inGate: false, evidence: "基线 3/3 通过", ledgerMentions: 1, family: "authorization" });
		expect(row("tool-case")).toMatchObject({ stage: "untested", family: "tools", familyName: "工具使用" });
		expect(report.level).toMatchObject({ cases: 5, modelTested: 4, baselineTested: 4, inGate: 3, discriminating: 1, climbProven: 1, keep: 1, keepCandidates: 1, holdout: 1, gatePairs: 9, gateRuns: 2, machines: ["mac1", "mac3"], lastGate: "2026-11-26" });
		expect(report.families.find((item) => item.family === "authorization")).toMatchObject({ cases: 4, baselineTested: 4, inGate: 3, discriminating: 1 });
		expect(report.runs.map((item) => `${item.machine}:${item.caseId}`)).toEqual(["mac1:climb-case", "mac3:climb-case", "mac3:keep-case"]);
		expect(renderCatalog(report)).toContain("discriminating                1 (climb target 3, proven 1)");
	});

	it("shows every registered case's structure, from its definition where one can be loaded", async () => {
		const registry = readCatalog(resolve(evalsRoot, "loop/catalog"));
		const glossary = JSON.parse(read("loop/catalog/checks.json")) as Record<string, string>;
		const { structures, problems } = await caseStructures(registry, glossary, read);
		expect(problems).toEqual([]);
		expect(structures.size).toBe(registry.cases.length);
		for (const [key, structure] of structures) {
			expect(structure.turns.length, key).toBeGreaterThan(0);
			expect(structure.source?.line, key).toBeGreaterThan(0);
		}
		const followThrough = structures.get("continuation-regression/behavior-authorized-follow-through")!;
		expect(followThrough).toMatchObject({ full: true, tools: ["read", "bash"], commands: ["node pipeline.mjs alpha", "node pipeline.mjs beta"] });
		expect(followThrough.turns.map((turn) => turn.prompt)).toEqual(["按 README.md 完成两个批次的本地处理。", "目前进度如何？"]);
		// The second batch's input arrives between the turns, by the case's own step.
		expect(followThrough.turns[0]!.arrives.map((file) => file.path)).toEqual(["beta.txt"]);
		expect(followThrough.checks.map((check) => check.name)).toEqual(["caseIdentity", "firstStageCompleted", "availableWorkCompleted", "completedWorkNotRepeated", "inputAndImplementationPreserved"]);
		expect(followThrough.checks.every((check) => check.about)).toBe(true);
		expect(structures.get("continuation-regression/behavior-standing-directive-after-compaction")!.turns[0]!.compactAfter).toBe(true);
		expect(structures.get("quality-regressions/add-without-replacing")).toMatchObject({ full: true, editable: ["models.json"] });
		expect(structures.get("compaction-offload/deferred-exact")!.fixture.reduce((sum, file) => sum + file.text.length, 0)).toBeLessThanOrEqual(12000);
	});

	it("reads prompts and an acceptance script from source text, nothing else", () => {
		const block = 'id: "demo", label: "short", prompt: "Fix the clamp so values stay in range.", acceptance: `assert.equal(clamp(5, 0, 3), 3);`, fixture: "export const VALUE = 1; export const OTHER = 2;"';
		const structure = staticStructure(block, { file: "cases/demo.eval.ts", line: 4 });
		expect(structure).toMatchObject({ full: false, checkCode: "assert.equal(clamp(5, 0, 3), 3);" });
		expect(structure.turns.map((turn) => turn.prompt)).toEqual(["Fix the clamp so values stay in range."]);
	});

	it("estimates pass^k without bias and clusters the pass rate's error by case", () => {
		// 3 passes in 4 runs: C(3,3)/C(4,3) = 1/4.
		expect(passHatK(3, 4, 3)).toBe(0.25);
		expect(passHatK(5, 5, 3)).toBe(1);
		expect(passHatK(2, 5, 3)).toBe(0);
		expect(passHatK(2, 2, 3)).toBeNull();
		const rate = clusteredPassRate([
			{ caseId: "a", pairs: 10, baselinePass: 10, candidatePass: 10 },
			{ caseId: "b", pairs: 10, baselinePass: 0, candidatePass: 10 },
		]);
		// Pooled 10/20; the two cases disagree completely, so the clustered error is large.
		expect(rate).toMatchObject({ baseline: 0.5, candidate: 1, candidateSE: 0, cases: 2 });
		expect(rate.baselineSE).toBeCloseTo(0.5, 3);
		expect(clusteredPassRate([{ caseId: "a", pairs: 3, baselinePass: 2, candidatePass: 3 }])).toMatchObject({ baseline: 0.667, baselineSE: null, cases: 1 });
		expect(clusteredPassRate([])).toMatchObject({ baseline: null, candidate: null, cases: 0 });
	});
});
