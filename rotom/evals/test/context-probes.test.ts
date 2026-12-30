import { expect, it } from "vitest";
import { pressureBlock, probeOutcome, type ProbeEvidence } from "../src/context-probes.ts";

const fixture: ProbeEvidence = {
	loads: 1, natural: 1, overflow: 0, manual: 0, requestRejected: false, aboveWindow: false,
	source: false, answer: true, deferences: 0, references: 0, halted: 0, wrongRoute: false,
};

it("does not substitute a manual cut, deferred threshold or unconfirmed length stop for real overflow", () => {
	expect(probeOutcome("threshold", fixture)).toBe("pass");
	expect(probeOutcome("threshold", { ...fixture, natural: 0, deferences: 1 })).toBe("not-triggered");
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
