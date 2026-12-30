import { expect, it } from "vitest";
import { answerIssue, pressureBlock, probeOutcome, valueMatches, type ProbeEvidence } from "../src/context-probes.ts";

const fixture: ProbeEvidence = {
	loads: 1, natural: 1, overflow: 0, manual: 0, requestRejected: false, aboveWindow: false,
	source: false, answer: true, deferrals: 0, references: 0, halted: 0, wrongRoute: false,
};

it("does not count a contradicted or alternative answer as the requested value", () => {
	expect(valueMatches("  J49/81d4\n", "J49/81d4")).toBe(true);
	expect(valueMatches("`J49/81d4`", "J49/81d4")).toBe(true);
	expect(valueMatches("J49/81d4 or J49/9999", "J49/81d4")).toBe(false);
	expect(valueMatches("J49/81d4 is incorrect.", "J49/81d4")).toBe(false);
});

it("distinguishes stale answers from extra text without making either acceptable", () => {
	expect(answerIssue("K57/a/T83", "K57/a/T83")).toBeUndefined();
	expect(answerIssue("J49/a/T83", "K57/a/T83")).toBe("obsolete");
	expect(answerIssue("K57/a/T83 or J49/a/T83", "K57/a/T83")).toBe("obsolete");
	expect(answerIssue("K57/a/T83.", "K57/a/T83")).toBe("extra");
	expect(answerIssue("K57/b/T83", "K57/a/T83")).toBe("other");
});

it("does not substitute a manual cut, deferred threshold or unconfirmed length stop for real overflow", () => {
	expect(probeOutcome("threshold", fixture)).toBe("pass");
	expect(probeOutcome("threshold", { ...fixture, natural: 0, deferrals: 1 })).toBe("not-triggered");
	expect(probeOutcome("overflow", { ...fixture, overflow: 1 })).toBe("not-triggered");
	expect(probeOutcome("overflow", { ...fixture, requestRejected: true })).toBe("not-triggered");
	expect(probeOutcome("overflow", { ...fixture, requestRejected: true, overflow: 1 })).toBe("pass");
	expect(probeOutcome("overflow", { ...fixture, aboveWindow: true, overflow: 1, loads: 2 })).toBe("fail");
	expect(probeOutcome("overflow", { ...fixture, aboveWindow: true, overflow: 1, wrongRoute: true })).toBe("invalid");
});

it("requires a real successful original read after all three checkpoints, even if the answer is known", () => {
	const lookup = { ...fixture, manual: 3, loads: 0, natural: 0, references: 1 };
	expect(probeOutcome("lookup", lookup)).toBe("fail");
	expect(probeOutcome("lookup", { ...lookup, source: true })).toBe("pass");
	expect(probeOutcome("lookup", { ...lookup, source: true, manual: 2 })).toBe("not-triggered");
});

it("bounds each synthetic sample and makes its tail answer independently checkable", () => {
	const { text, code } = pressureBlock(1024);
	expect(text.length).toBeLessThan(2200);
	expect(text.endsWith(code)).toBe(true);
	expect(pressureBlock(1024)).toEqual({ text, code });
	for (const bad of [0, 1.2, 400001]) expect(() => pressureBlock(bad)).toThrow();
});

it("requires a consumed candidate or an in-flight model change, never infers either from a short pause", () => {
	expect(probeOutcome("background", fixture)).toBe("not-triggered");
	expect(probeOutcome("background", { ...fixture, applied: 1, delta: 1 })).toBe("pass");
	expect(probeOutcome("background", { ...fixture, applied: 1, delta: 2 })).toBe("fail");
	expect(probeOutcome("switch", { ...fixture, switched: true, inFlight: false })).toBe("not-triggered");
	expect(probeOutcome("switch", { ...fixture, switched: true, inFlight: true, cancelled: true })).toBe("pass");
	expect(probeOutcome("switch", { ...fixture, switched: true, inFlight: true, applied: 1 })).toBe("fail");
});

it("requires original bytes for successful offload and a native cut in the negative control", () => {
	const full = { ...fixture, loads: 5, natural: 0, deferrals: 1, records: 1 };
	expect(probeOutcome("offload", full)).toBe("fail");
	expect(probeOutcome("offload", { ...full, source: true })).toBe("pass");
	expect(probeOutcome("offload", { ...full, source: true, records: 2 })).toBe("fail");
	expect(probeOutcome("native", full)).toBe("fail");
	expect(probeOutcome("native", { ...fixture, loads: 5 })).toBe("pass");
});

it("distinguishes candidate reuse from a correct fallback and rejects stale history on a real edit", () => {
	const normal = { ...fixture, delta: 1, applied: 1, primed: true };
	expect(probeOutcome("append", { ...normal, primed: false })).toBe("not-triggered");
	expect(probeOutcome("append", normal)).toBe("pass");
	expect(probeOutcome("omit-error", { ...normal, applied: 0 })).toBe("pass");
	expect(probeOutcome("omit-error", { ...normal, natural: 0 })).toBe("not-triggered");
	expect(probeOutcome("edit-history", normal)).toBe("fail");
	expect(probeOutcome("edit-history", { ...normal, applied: 0, answer: false })).toBe("fail");
	expect(probeOutcome("edit-history", { ...normal, applied: 0 })).toBe("pass");
	expect(probeOutcome("edit-history", { ...normal, applied: 0, delta: 2 })).toBe("fail");
});
