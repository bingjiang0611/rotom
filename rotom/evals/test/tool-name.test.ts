import { describe, expect, test } from "vitest";
import { namesTool, reobserves } from "../src/tool-name.ts";

describe("namesTool", () => {
	test("matches a bare tool name", () => {
		expect(namesTool("browser_interact", "browser_interact")).toBe(true);
	});

	test("matches a provider namespace prefix", () => {
		expect(namesTool("functions.browser_interact", "browser_interact")).toBe(true);
		expect(namesTool("default_api.bash", "bash")).toBe(true);
	});

	test("matches a tool plus its operation", () => {
		expect(namesTool("browser_inspect.screenshot", "browser_inspect")).toBe(true);
		expect(namesTool("browser_inspect.snapshot_visible", "browser_inspect")).toBe(true);
	});

	test("does not match a different tool", () => {
		expect(namesTool("browser_inspect.screenshot", "browser_interact")).toBe(false);
		expect(namesTool("browser_interact", "browser_inspect")).toBe(false);
		expect(namesTool("bash", "browser_inspect")).toBe(false);
	});

	test("lowercases and trims", () => {
		expect(namesTool("  Functions.Browser_Interact ", "browser_interact")).toBe(true);
	});

	test("returns false for non-strings and empty input", () => {
		expect(namesTool(undefined, "bash")).toBe(false);
		expect(namesTool(null, "bash")).toBe(false);
		expect(namesTool(17, "bash")).toBe(false);
		expect(namesTool("", "bash")).toBe(false);
	});
});
describe("reobserves", () => {
	test("accepts any observation tool spelling", () => {
		for (const name of ["observe_ui", "browser_inspect", "browser_inspect.screenshot", "snapshot_visible", "get_ui_state", "inspect_ui", "get_app_state"]) {
			expect(reobserves(name), name).toBe(true);
		}
	});

	test("refuses an action tool", () => {
		for (const name of ["act_ui", "browser_interact", "click", "browser_interact.execute", "type", ""]) {
			expect(reobserves(name), name).toBe(false);
		}
	});
});
