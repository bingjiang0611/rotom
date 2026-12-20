import { mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTextOutput, lsTool } from "./tools-cases-support.ts";

export function registerLsToolCases(): void {
	describe("ls tool", () => {
		let testDir: string;

		beforeEach(() => {
			// Create a unique temporary directory for each test
			testDir = join(tmpdir(), `coding-agent-test-${Date.now()}`);
			mkdirSync(testDir, { recursive: true });
		});

		afterEach(() => {
			vi.restoreAllMocks();
			// Clean up test directory
			rmSync(testDir, { recursive: true, force: true });
		});

		it("should list dotfiles and directories", async () => {
			writeFileSync(join(testDir, ".hidden-file"), "secret");
			mkdirSync(join(testDir, ".hidden-dir"));

			const result = await lsTool.execute("test-call-15", { path: testDir });
			const output = getTextOutput(result);

			expect(output).toContain(".hidden-file");
			expect(output).toContain(".hidden-dir/");
		});

		it("should treat limits below 1 as 1 and floor fractional limits", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			for (const limit of [0, -5, 0.5, 1.9]) {
				const result = await lsTool.execute("test-call-ls-small-limit", { path: testDir, limit });
				expect(getTextOutput(result)).toBe("a.txt\n\n[1 entries limit reached. Use limit=2 for more]");
				expect(result.details).toEqual({ entryLimitReached: 1 });
			}
		});

		it("should report the entry limit only when more entries exist", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			const result = await lsTool.execute("test-call-ls-exact-limit", { path: testDir, limit: 3 });
			expect(getTextOutput(result)).toBe("a.txt\nb.txt\nc.txt");
			expect(result.details).toBeUndefined();
		});
	});
}
