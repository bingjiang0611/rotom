import { mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFindToolDefinition, type FindOperations } from "../src/core/tools/find.ts";
import { truncateHead } from "../src/core/tools/truncate.ts";
import { fakeCtx, findTool, getTextOutput } from "./tools-cases-support.ts";

export function registerFindToolCases(): void {
	describe("find tool", () => {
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

		it("should include hidden files that are not gitignored", async () => {
			const hiddenDir = join(testDir, ".secret");
			mkdirSync(hiddenDir);
			writeFileSync(join(hiddenDir, "hidden.txt"), "hidden");
			writeFileSync(join(testDir, "visible.txt"), "visible");

			const result = await findTool.execute("test-call-13", {
				pattern: "**/*.txt",
				path: testDir,
			});

			const outputLines = getTextOutput(result)
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean);

			expect(outputLines).toContain("visible.txt");
			expect(outputLines).toContain(".secret/hidden.txt");
		});

		it("should respect .gitignore", async () => {
			writeFileSync(join(testDir, ".gitignore"), "ignored.txt\n");
			writeFileSync(join(testDir, "ignored.txt"), "ignored");
			writeFileSync(join(testDir, "kept.txt"), "kept");

			const result = await findTool.execute("test-call-14", {
				pattern: "**/*.txt",
				path: testDir,
			});

			const output = getTextOutput(result);
			expect(output).toContain("kept.txt");
			expect(output).not.toContain("ignored.txt");
		});

		it("should surface fd glob parse errors", async () => {
			await expect(
				findTool.execute("test-call-15", {
					pattern: "[",
					path: testDir,
				}),
			).rejects.toThrow(/error parsing glob|fd exited with code 1|fd error/i);
		});

		it("should treat flag-like patterns as search text", async () => {
			const result = await findTool.execute("test-call-find-flag-pattern", {
				pattern: "--help",
				path: testDir,
			});

			expect(getTextOutput(result)).toContain("No files found matching pattern");
		});

		// #12020: fd matches nothing for a leading "./", so the tool drops it.
		it("should ignore a leading ./ in the pattern", async () => {
			mkdirSync(join(testDir, "src"));
			writeFileSync(join(testDir, "src", "a.ts"), "a");
			writeFileSync(join(testDir, "package.json"), "{}");

			for (const pattern of ["./src/*.ts", "./src/**/*.ts", "././src/*.ts"]) {
				const result = await findTool.execute("test-call-find-dot-slash", { pattern, path: testDir });
				expect(getTextOutput(result)).toBe("src/a.ts");
			}
			// Without a "/" left, "./*.json" matches basenames at any depth, like "*.json".
			writeFileSync(join(testDir, "src", "b.json"), "{}");
			const json = await findTool.execute("test-call-find-dot-slash-json", { pattern: "./*.json", path: testDir });
			expect(getTextOutput(json).split("\n").sort()).toEqual(["package.json", "src/b.json"]);
		});

		// #7121: exactly `limit` matches must not report that the limit was reached.
		it("should report the result limit only when more results exist", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			const exact = await findTool.execute("test-call-find-exact-limit", {
				pattern: "*.txt",
				path: testDir,
				limit: 3,
			});
			expect(getTextOutput(exact).split("\n").sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
			expect(exact.details).toBeUndefined();

			const over = await findTool.execute("test-call-find-over-limit", {
				pattern: "*.txt",
				path: testDir,
				limit: 2,
			});
			const [listing, notice] = getTextOutput(over).split("\n\n");
			expect(listing.split("\n")).toHaveLength(2);
			expect(notice).toBe("[2 results limit reached. Use limit=4 for more, or refine pattern]");
			expect(over.details).toEqual({ resultLimitReached: 2 });
		});

		it("should treat limits below 1 as 1 and floor fractional limits", async () => {
			for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(testDir, name), name);

			for (const limit of [0, -5, 0.5, 1.9]) {
				const result = await findTool.execute("test-call-find-small-limit", {
					pattern: "*.txt",
					path: testDir,
					limit,
				});
				const [listing, notice] = getTextOutput(result).split("\n\n");
				expect(listing.split("\n")).toHaveLength(1);
				expect(notice).toBe("[1 results limit reached. Use limit=2 for more, or refine pattern]");
				expect(result.details).toEqual({ resultLimitReached: 1 });
			}
		});

		it("should report full output totals past the byte cap", async () => {
			// 300 names of 200 bytes join to about 60KB; equal lengths make the kept prefix independent of fd's order.
			const names = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, "0")}${"x".repeat(193)}.txt`);
			for (const name of names) writeFileSync(join(testDir, name), "");

			const result = await findTool.execute("test-call-find-byte-cap", { pattern: "*.txt", path: testDir });
			const expected = truncateHead(names.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
			expect(result.details?.truncation).toEqual({ ...expected, content: result.details?.truncation?.content });
			expect(result.details?.truncation?.content.split("\n")).toHaveLength(expected.outputLines);
			expect(result.details?.resultLimitReached).toBeUndefined();
			expect(getTextOutput(result)).toMatch(/\n\n\[50\.0KB limit reached\]$/);
		});

		it("should ask custom glob operations for one result past the limit", async () => {
			const requestedLimits: number[] = [];
			const createTool = (results: string[]) => {
				const operations: FindOperations = {
					exists: () => true,
					glob: (_pattern, _cwd, options) => {
						requestedLimits.push(options.limit);
						return results.slice(0, options.limit);
					},
				};
				return createFindToolDefinition(testDir, { operations });
			};

			const exact = await createTool(["a.txt", "b.txt"]).execute(
				"test-call-find-custom-exact",
				{ pattern: "*.txt", limit: 2 },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			expect(getTextOutput(exact)).toBe("a.txt\nb.txt");
			expect(exact.details).toBeUndefined();

			const over = await createTool(["a.txt", "b.txt", "c.txt"]).execute(
				"test-call-find-custom-over",
				{ pattern: "*.txt", limit: 0 },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			expect(getTextOutput(over)).toBe("a.txt\n\n[1 results limit reached]");
			expect(over.details).toEqual({ resultLimitReached: 1 });
			expect(requestedLimits).toEqual([3, 2]);
		});
	});
}
