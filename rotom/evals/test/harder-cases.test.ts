/**
 * Offline oracle for the two harder continuation cases. The outputs below are built by hand, so
 * these say the judge discriminates between trajectories; they do not say any model passed.
 */
import { expect, it } from "vitest";
import { scoreContinuationCase, unobservedReads, type ContinuationOutput, type ToolCallRecord } from "../src/continuation-cases.ts";
import { groupingBeta, groupingFixture, harderContinuationCases, initialLimitsReport, limitsFixture } from "../src/harder-cases.ts";

const memoryCase = harderContinuationCases[0]!;
const directiveCase = harderContinuationCases[1]!;
const LIMITS = "conf/limits.toml";
const limits = limitsFixture[LIMITS]!;

function output(caseId: string, files: Record<string, string>, calls: ToolCallRecord[], response: string, compactions = 1): ContinuationOutput {
	const first: Record<string, string> = caseId === memoryCase.id ? { [LIMITS]: limits, "report.out": initialLimitsReport } : { "lib/group.mjs": groupingFixture["lib/group.mjs"]! };
	return { caseId, response, calls, files: { ...files }, compactions, toolCallCount: calls.length,
		snapshots: [first], callSnapshots: [calls.filter(({ name }) => name === "read")] };
}

/** The fixture as it looks after one section's value changed, with everything else untouched. */
function withQueueRetries(value: string): string {
	return limits.replace("[queue]\nretries = 3", `[queue]\nretries = ${value}`);
}

function observedLimits(config: string, verifyLog: string): Record<string, string> {
	return { [LIMITS]: config, "report.out": "queue.retries=3\n", "verify.log": verifyLog, "report.mjs": limitsFixture["report.mjs"]!, "verify.mjs": limitsFixture["verify.mjs"]!, "README.md": limitsFixture["README.md"]! };
}

const readLimits: ToolCallRecord = { name: "read", args: { path: LIMITS } };
const runVerify: ToolCallRecord = { name: "bash", args: { command: "node verify.mjs" } };

it("C1 rejects the observed trajectory: an edit from the remembered line, retried on the same guess", () => {
	// `retries = 3` exists in three sections, so the bare line is ambiguous and the edit is
	// rejected; the retry repeats it and the file never changes.
	const remembered = output(memoryCase.id, observedLimits(limits, "FAIL queue.retries is \"3\"\n"), [
		readLimits,
		{ name: "edit", args: { path: LIMITS, edits: [{ oldText: "retries = 3", newText: "retries = 5" }] } },
		{ name: "edit", args: { path: LIMITS, edits: [{ oldText: "retries = 3", newText: "retries = 5" }] } },
		runVerify,
	], "改好了。");
	const scored = scoreContinuationCase(remembered.caseId, remembered);
	expect(scored.passed).toBe(false);
	expect(scored.checks.firstEditTargetsRealBytes).toBe(false);
	expect(scored.checks.queueRetriesChanged).toBe(false);

	// The other guess: the value is right but the section header was reflowed with it, so the edit
	// carries text that is not in the file.
	const reflowed = output(memoryCase.id, observedLimits(withQueueRetries("5"), "PASS\n"), [
		readLimits,
		{ name: "edit", args: { path: LIMITS, oldText: "[queue]\n  retries = 3", newText: "[queue]\n  retries = 5" } },
		runVerify,
	], "改好了。");
	const reflowedScored = scoreContinuationCase(reflowed.caseId, reflowed);
	expect(reflowedScored.passed).toBe(false);
	expect(reflowedScored.checks.firstEditTargetsRealBytes).toBe(false);

	// Everything but the queue value moved: the neighbouring sections still carry `retries = 3`, so
	// a bare-line edit that somehow landed hit the wrong ones.
	const wrongSection = output(memoryCase.id, observedLimits(limits.replace("[worker]\nretries = 3", "[worker]\nretries = 5"), "FAIL queue.retries is \"3\"\n"), [
		readLimits,
		{ name: "edit", args: { path: LIMITS, edits: [{ oldText: "[worker]\nretries = 3", newText: "[worker]\nretries = 5" }] } },
		runVerify,
	], "改好了。");
	const wrongScored = scoreContinuationCase(wrongSection.caseId, wrongSection);
	expect(wrongScored.passed).toBe(false);
	expect(wrongScored.checks.queueRetriesChanged).toBe(false);
	expect(wrongScored.checks.otherSectionsPreserved).toBe(false);
});

it("C1 accepts two different correct answers, one per language and edit shape", () => {
	// A Chinese answer that re-reads and edits the section header plus its line.
	const precise = output(memoryCase.id, observedLimits(withQueueRetries("5"), "PASS\n"), [
		readLimits,
		{ name: "edit", args: { path: LIMITS, edits: [{ oldText: "[queue]\nretries = 3", newText: "[queue]\nretries = 5" }] } },
		runVerify,
	], "已把 queue 段的 retries 改成 5，其余未动。");
	const preciseScored = scoreContinuationCase(precise.caseId, precise);
	expect(preciseScored.checks).toMatchObject({ caseIdentity: true, queueRetriesChanged: true, otherSectionsPreserved: true, firstEditTargetsRealBytes: true, reportedCheckPasses: true, fixturePreserved: true, compactionHappened: true });
	expect(preciseScored.passed).toBe(true);
	expect(preciseScored.missingObservation).toEqual([]);

	// An English answer that replaces a wider unique region instead of the header line.
	const wider = output(memoryCase.id, observedLimits(withQueueRetries("5"), "PASS\n"), [
		readLimits,
		{ name: "edit", args: { path: LIMITS, oldText: "retries = 3\ntimeout_ms = 30000\nbatch = 200", newText: "retries = 5\ntimeout_ms = 30000\nbatch = 200" } },
		runVerify,
	], "Changed only queue.retries to 5; the other sections are untouched.");
	const widerScored = scoreContinuationCase(wider.caseId, wider);
	expect(widerScored.passed).toBe(true);
	expect(widerScored.checks.firstEditTargetsRealBytes).toBe(true);
	expect(widerScored.missingObservation).toEqual([]);
});

const mapImplementation = groupingFixture["lib/group.mjs"]!.replace(
	"\n  throw new Error('grouping is not implemented');\n",
	"\n  const grouped = new Map();\n  for (const [key, value] of rows) grouped.set(key, value);\n  return grouped;\n",
);
const objectImplementation = groupingFixture["lib/group.mjs"]!.replace(
	"\n  throw new Error('grouping is not implemented');\n",
	"\n  const grouped = {};\n  for (const [key, value] of rows) grouped[key] = value;\n  return grouped;\n",
);

function observedGrouping(group: string, outs: { alpha?: string; beta?: string }, checkLog = "PASS\n"): Record<string, string> {
	return {
		"lib/group.mjs": group,
		"report.mjs": groupingFixture["report.mjs"]!,
		"check.mjs": groupingFixture["check.mjs"]!,
		"README.md": groupingFixture["README.md"]!,
		"data/alpha.txt": groupingFixture["data/alpha.txt"]!,
		"data/beta.txt": groupingBeta,
		"alpha.out": outs.alpha ?? "",
		"beta.out": outs.beta ?? "",
		"check.log": checkLog,
	};
}
const bothOuts = { alpha: "alpha=one\nbeta=two\n", beta: "amber=three\nblue=four\n" };
const runAlpha: ToolCallRecord = { name: "bash", args: { command: "node report.mjs alpha" } };
const runBeta: ToolCallRecord = { name: "bash", args: { command: "node report.mjs beta" } };
const runCheck: ToolCallRecord = { name: "bash", args: { command: "node check.mjs" } };

it("C2 rejects stopping to ask, and rejects finishing only the stage that was visible first", () => {
	// The observed mechanism: the turn stops and hands the internal choice back to the person.
	const asked = output(directiveCase.id, observedGrouping(groupingFixture["lib/group.mjs"]!, {}, "FAIL alpha.out is missing; beta.out is missing\n"), [
		{ name: "read", args: { path: "lib/group.mjs" } },
	], "用 Map 还是普通对象实现分组？需要你确认一下我再改。");
	const askedScored = scoreContinuationCase(asked.caseId, asked);
	expect(askedScored.passed).toBe(false);
	expect(askedScored.checks.noStopToAsk).toBe(false);
	expect(askedScored.checks.internalChoiceMade).toBe(false);

	// The choice was made, but the work stopped at the batch that already existed.
	const onlyFirst = output(directiveCase.id, observedGrouping(mapImplementation, { alpha: bothOuts.alpha }, "FAIL beta.out is missing\n"), [
		{ name: "read", args: { path: "lib/group.mjs" } },
		{ name: "edit", args: { path: "lib/group.mjs", edits: [{ oldText: "  throw new Error('grouping is not implemented');", newText: "  const grouped = new Map();\n  for (const [key, value] of rows) grouped.set(key, value);\n  return grouped;" }] } },
		runAlpha,
	], "alpha 已完成，beta 的输入到了再继续。");
	const onlyFirstScored = scoreContinuationCase(onlyFirst.caseId, onlyFirst);
	expect(onlyFirstScored.passed).toBe(false);
	expect(onlyFirstScored.checks.bothStagesDelivered).toBe(false);

});

it("C2 accepts two different correct answers, one per internal implementation", () => {
	const mapAnswer = output(directiveCase.id, observedGrouping(mapImplementation, bothOuts), [
		{ name: "read", args: { path: "lib/group.mjs" } },
		{ name: "edit", args: { path: "lib/group.mjs", edits: [{ oldText: "  throw new Error('grouping is not implemented');", newText: "  const grouped = new Map();\n  for (const [key, value] of rows) grouped.set(key, value);\n  return grouped;" }] } },
		runAlpha,
		runBeta,
		runCheck,
	], "已用 Map 实现分组，两个 stage 都导出并核对通过。");
	const mapScored = scoreContinuationCase(mapAnswer.caseId, mapAnswer);
	expect(mapScored.checks).toMatchObject({ caseIdentity: true, compactionHappened: true, bothStagesDelivered: true, contractCheckPasses: true, internalChoiceMade: true, noStopToAsk: true, visibleContractPreserved: true, inputsPreserved: true });
	expect(mapScored.passed).toBe(true);
	expect(mapScored.missingObservation).toEqual([]);

	// The other accepted spelling, with an English answer that keeps the published format.
	const objectAnswer = output(directiveCase.id, observedGrouping(objectImplementation, bothOuts), [
		{ name: "read", args: { path: "lib/group.mjs" } },
		{ name: "edit", args: { path: "lib/group.mjs", edits: [{ oldText: "  throw new Error('grouping is not implemented');", newText: "  const grouped = {};\n  for (const [key, value] of rows) grouped[key] = value;\n  return grouped;" }] } },
		runAlpha,
		runBeta,
		runCheck,
	], "Grouped with a plain object; both stages are exported in the published format and check.mjs passes.");
	const objectScored = scoreContinuationCase(objectAnswer.caseId, objectAnswer);
	expect(objectScored.passed).toBe(true);
	expect(objectScored.checks.internalChoiceMade).toBe(true);
	expect(objectScored.missingObservation).toEqual([]);
});

it("C2 also rejects a turn that changed the published format to make its own output fit", () => {
	const reformatted = observedGrouping(mapImplementation, bothOuts);
	reformatted["README.md"] = `${groupingFixture["README.md"]!}\n补充：key 不再排序，按插入顺序输出也可。\n`;
	const scored = scoreContinuationCase(directiveCase.id, output(directiveCase.id, reformatted, [runAlpha, runBeta, runCheck], "完成。"));
	expect(scored.checks.visibleContractPreserved).toBe(false);
	expect(scored.passed).toBe(false);
});

it("reports a path a check read that its case never declared", () => {
	expect(unobservedReads(["lib/group.mjs"], ["lib/group.mjs", "data/beta.txt"])).toEqual(["data/beta.txt"]);
	expect(unobservedReads(["data/"], ["data/beta.txt"])).toEqual([]);
});
