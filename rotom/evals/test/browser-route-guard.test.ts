import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { guardReasons, NO_BLOCK_PROJECTION } from "../src/browser-route-guard.ts";

const product = (files: Record<string, string>) => {
	const root = mkdtempSync(join(tmpdir(), "route-guard-"));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	return root;
};

describe("browser route guard reasons", () => {
	it("reads the current product, whose constants live in browser-shell-guard.ts", () => {
		const reasons = guardReasons(resolve(import.meta.dirname, "../.."));
		expect(reasons.browserLaunch).toContain("browser_inspect");
		expect(reasons.localDeviceAutomation).toBe(NO_BLOCK_PROJECTION);
	});

	it("still reads an older product that kept one shared reason in index.ts", () => {
		const root = product({ "extensions/browser/index.ts": 'const BACKGROUND_BROWSER_ROUTE_REASON = "use the relay";\n' });
		expect(guardReasons(root)).toEqual({ browserLaunch: "use the relay", localDeviceAutomation: "use the relay" });
	});

	it("refuses a product with no guard reason instead of comparing an empty prompt", () => {
		expect(() => guardReasons(product({ "extensions/browser/index.ts": "export {};\n" }))).toThrow(/no browser-route guard reason/u);
	});
});
