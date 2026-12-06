import { describe, expect, it } from "vitest";
import { compareLabels, type CorrectionLabel } from "../src/loop/label-check.ts";

const label = (id: string, value: "TP" | "FP", subtype?: string): CorrectionLabel => ({ id, label: value, ...(subtype ? { subtype } : {}) });

describe("label-agree", () => {
	it("scores agreement beyond chance, on corrections and on the rest", () => {
		const a = [label("1", "TP"), label("2", "TP"), label("3", "FP", "new-task"), label("4", "FP"), label("5", "FP"), label("6", "TP", "boundary"), label("7", "FP")];
		const b = [label("1", "TP"), label("2", "TP"), label("3", "TP"), label("4", "FP"), label("5", "FP"), label("6", "FP"), label("8", "FP")];
		const result = compareLabels(a, b);
		expect(result).toMatchObject({ both: 6, onlyA: 1, onlyB: 1, tpTp: 2, tpFp: 1, fpTp: 1, fpFp: 2, disagreementsBySubtype: { "new-task": 1, boundary: 1 }, disagreements: ["3", "6"] });
		expect(result.observed).toBeCloseTo(4 / 6);
		// Both mark half the shared messages TP, so chance agreement is 0.5 and kappa (0.667 - 0.5) / 0.5.
		expect(result.kappa).toBeCloseTo(1 / 3);
		expect(result.positiveAgreement).toBeCloseTo(4 / 6);
		expect(result.consensus.map((item) => item.id)).toEqual(["1", "2", "4", "5"]);
	});

	it("does not let rare corrections hide behind raw agreement", () => {
		const a = [...Array.from({ length: 18 }, (_, i) => label(`n${i}`, "FP")), label("p1", "TP"), label("p2", "TP")];
		const b = [...Array.from({ length: 18 }, (_, i) => label(`n${i}`, "FP")), label("p1", "FP"), label("p2", "FP")];
		const result = compareLabels(a, b);
		expect(result.observed).toBeCloseTo(0.9);
		expect(result.kappa).toBeCloseTo(0);
		expect(result.positiveAgreement).toBe(0);
	});

	it("reports nothing when the files share no message", () => {
		const result = compareLabels([label("1", "TP")], [label("2", "TP")]);
		expect(result).toMatchObject({ both: 0, observed: null, kappa: null, positiveAgreement: null });
	});
});
