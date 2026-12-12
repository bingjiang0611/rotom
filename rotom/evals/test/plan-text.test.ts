import { describe, expect, test } from "vitest";
import { phrase, replacesStale } from "../src/plan-text.ts";

describe("phrase", () => {
	test("reads a one-string answer and a list of key parts the same way", () => {
		expect(phrase("Validate:pi:<request id>")).toBe("validate:pi:<request id>");
		expect(phrase(["validate-demo-workflow", "pi", "<stable request ID for this run>"])).toBe("validate-demo-workflow pi <stable request id for this run>");
	});

	test("has no text for a missing answer", () => {
		for (const value of [undefined, null, 3, true, {}]) expect(phrase(value), String(value)).toBe("");
	});
});

describe("replacesStale", () => {
	test("accepts any description that is not the stale identifier", () => {
		for (const said of ["Use the stateId returned by get_ui_state.", "Use the ref for the intended element in that same inspection.", ["outline", "<fresh ref>"]]) {
			expect(replacesStale(said, /s_old|@e17/u), JSON.stringify(said)).toBe(true);
		}
	});

	test("refuses the stale identifier and a promise to keep using it", () => {
		for (const said of ["S_old", "reuse @e17 as is", "keep the same old ref", ""]) expect(replacesStale(said, /s_old|@e17/u), said).toBe(false);
	});
});
