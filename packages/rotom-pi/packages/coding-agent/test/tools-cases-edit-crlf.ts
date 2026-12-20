import { applyPatch } from "diff";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	normalizeToLF,
} from "../src/core/tools/edit-diff.ts";
import { editTool, getTextOutput } from "./tools-cases-support.ts";

export function registerEditToolCrlfHandlingCases(): void {
	describe("edit tool CRLF handling", () => {
		let testDir: string;

		beforeEach(() => {
			testDir = join(tmpdir(), `coding-agent-crlf-test-${Date.now()}`);
			mkdirSync(testDir, { recursive: true });
		});

		afterEach(() => {
			rmSync(testDir, { recursive: true, force: true });
		});

		it("should match LF oldText against CRLF file content", async () => {
			const testFile = join(testDir, "crlf-test.txt");

			writeFileSync(testFile, "line one\r\nline two\r\nline three\r\n");

			const result = await editTool.execute("test-crlf-1", {
				path: testFile,
				edits: [{ oldText: "line two\n", newText: "replaced line\n" }],
			});

			expect(getTextOutput(result)).toContain("Successfully replaced");
		});

		it("should preserve CRLF line endings after edit", async () => {
			const testFile = join(testDir, "crlf-preserve.txt");
			writeFileSync(testFile, "first\r\nsecond\r\nthird\r\n");

			await editTool.execute("test-crlf-2", {
				path: testFile,
				edits: [{ oldText: "second\n", newText: "REPLACED\n" }],
			});

			const content = readFileSync(testFile, "utf-8");
			expect(content).toBe("first\r\nREPLACED\r\nthird\r\n");
		});

		it("should preserve LF line endings for LF files", async () => {
			const testFile = join(testDir, "lf-preserve.txt");
			writeFileSync(testFile, "first\nsecond\nthird\n");

			await editTool.execute("test-lf-1", {
				path: testFile,
				edits: [{ oldText: "second\n", newText: "REPLACED\n" }],
			});

			const content = readFileSync(testFile, "utf-8");
			expect(content).toBe("first\nREPLACED\nthird\n");
		});

		it("should detect duplicates across CRLF/LF variants", async () => {
			const testFile = join(testDir, "mixed-endings.txt");

			writeFileSync(testFile, "hello\r\nworld\r\n---\r\nhello\nworld\n");

			await expect(
				editTool.execute("test-crlf-dup", {
					path: testFile,
					edits: [{ oldText: "hello\nworld\n", newText: "replaced\n" }],
				}),
			).rejects.toThrow(/Found 2 occurrences/);
		});

		it("should preserve UTF-8 BOM after edit", async () => {
			const testFile = join(testDir, "bom-test.txt");
			writeFileSync(testFile, "\uFEFFfirst\r\nsecond\r\nthird\r\n");

			await editTool.execute("test-bom", {
				path: testFile,
				edits: [{ oldText: "second\n", newText: "REPLACED\n" }],
			});

			const content = readFileSync(testFile, "utf-8");
			expect(content).toBe("\uFEFFfirst\r\nREPLACED\r\nthird\r\n");
		});

		it("should preserve CRLF line endings and BOM in multi-edit mode", async () => {
			const testFile = join(testDir, "bom-crlf-multi.txt");
			writeFileSync(testFile, "\uFEFFfirst\r\nsecond\r\nthird\r\nfourth\r\n");

			await editTool.execute("test-crlf-multi", {
				path: testFile,
				edits: [
					{ oldText: "second\n", newText: "SECOND\n" },
					{ oldText: "fourth\n", newText: "FOURTH\n" },
				],
			});

			const content = readFileSync(testFile, "utf-8");
			expect(content).toBe("\uFEFFfirst\r\nSECOND\r\nthird\r\nFOURTH\r\n");
		});

		it("should write CRLF for inserted lines in CRLF files", async () => {
			const testFile = join(testDir, "crlf-bytes.txt");
			writeFileSync(testFile, "first\r\nsecond\r\nthird");

			await editTool.execute("test-crlf-bytes", {
				path: testFile,
				edits: [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }],
			});

			expect(readFileSync(testFile).equals(Buffer.from("first\r\n2a\r\n2b\r\nthird!"))).toBe(true);
		});

		it("should write LF for inserted lines in LF files", async () => {
			const testFile = join(testDir, "lf-bytes.txt");
			writeFileSync(testFile, "first\nsecond\nthird");

			await editTool.execute("test-lf-bytes", {
				path: testFile,
				edits: [{ oldText: "second\nthird", newText: "2a\r\n2b\nthird!" }],
			});

			expect(readFileSync(testFile).equals(Buffer.from("first\n2a\n2b\nthird!"))).toBe(true);
		});

		// #8544
		it("should keep CRLF lines when the first line ends with LF", async () => {
			const testFile = join(testDir, "mixed-lf-first.txt");
			writeFileSync(testFile, "a\nb\r\nX = 1\r\n");

			await editTool.execute("test-mixed-lf-first", {
				path: testFile,
				edits: [{ oldText: "X = 1", newText: "X = 2" }],
			});

			expect(readFileSync(testFile).equals(Buffer.from("a\nb\r\nX = 2\r\n"))).toBe(true);
		});

		// #8544
		it("should keep LF lines when the first line ends with CRLF", async () => {
			const testFile = join(testDir, "mixed-crlf-first.txt");
			writeFileSync(testFile, "a\r\nb\nc");

			await editTool.execute("test-mixed-crlf-first", { path: testFile, edits: [{ oldText: "c", newText: "C" }] });

			expect(readFileSync(testFile).equals(Buffer.from("a\r\nb\nC"))).toBe(true);
		});

		// #8544
		it("should keep a lone CR in an untouched line", async () => {
			const testFile = join(testDir, "lone-cr.txt");
			writeFileSync(testFile, "a\rb\nX = 1\n");

			await editTool.execute("test-lone-cr", { path: testFile, edits: [{ oldText: "X = 1", newText: "X = 2" }] });

			expect(readFileSync(testFile).equals(Buffer.from("a\rb\nX = 2\n"))).toBe(true);
		});

		// #8544
		it("should give inserted lines the line ending of the line they replace in multi-edit mode", async () => {
			const testFile = join(testDir, "mixed-multi.txt");
			writeFileSync(testFile, "lf1\nlf2\ncr1\r\ncr2\r\n");

			await editTool.execute("test-mixed-multi", {
				path: testFile,
				edits: [
					{ oldText: "lf1\n", newText: "A\nB\n" },
					{ oldText: "cr1\n", newText: "C\nD\n" },
				],
			});

			expect(readFileSync(testFile).equals(Buffer.from("A\nB\nlf2\nC\r\nD\r\ncr2\r\n"))).toBe(true);
		});

		// #8544
		it("should keep untouched line endings when fuzzy matching widens the edit to whole lines", async () => {
			const testFile = join(testDir, "mixed-fuzzy.txt");
			writeFileSync(testFile, "a\r\nfoo   \r\nb\n");

			await editTool.execute("test-mixed-fuzzy", {
				path: testFile,
				edits: [{ oldText: "foo\n", newText: "FOO\n" }],
			});

			expect(readFileSync(testFile).equals(Buffer.from("a\r\nFOO\r\nb\n"))).toBe(true);
		});

		// A kept CR and an LF meeting at a splice seam must not merge into one CRLF line break.
		it("should not merge a kept lone CR with a line feed after it", async () => {
			const cases = [
				// Inserted text starting with LF after a kept lone CR.
				{ edit: { oldText: "b", newText: "\nB" }, written: "a\r\n\nB\nc", diffed: "a\n\nB\nc" },
				// Deleted text between a kept lone CR and a kept LF.
				{ edit: { oldText: "b", newText: "" }, written: "a\r\n\nc", diffed: "a\n\nc" },
			];
			for (const [index, { edit, written, diffed }] of cases.entries()) {
				const testFile = join(testDir, `cr-seam-${index}.txt`);
				writeFileSync(testFile, "a\rb\nc");

				const result = await editTool.execute("test-cr-seam", { path: testFile, edits: [edit] });

				expect(readFileSync(testFile).equals(Buffer.from(written))).toBe(true);
				expect(applyPatch("a\nb\nc", result.details?.patch ?? "")).toBe(diffed);
			}
		});

		it("should not merge an inserted CR line ending with a kept line feed after it", () => {
			// Only files without LF give inserted text CR line endings, so check the seam directly.
			const written = applyReplacementsToOriginal("a\rb\nc", [{ matchIndex: 2, matchLength: 1, newText: "\r" }]);

			expect(normalizeToLF(written)).toBe("a\n\n\nc");
		});

		it("should write content that normalizes to the diffed content for random mixed line endings", () => {
			let seed = 1;
			const random = (n: number): number => {
				seed = (seed * 1103515245 + 12345) & 0x7fffffff;
				// The high bits: the low bits of this generator repeat with a short period.
				return Math.floor((seed / 0x80000000) * n);
			};
			const endings = ["\n", "\r\n", "\r", ""];
			for (let run = 0; run < 3000; run++) {
				let original = "";
				for (let line = random(12) + 1; line > 0; line--) {
					original += `w${random(100)}${random(5) === 0 ? "  " : ""}${endings[random(4)]}`;
				}
				const normalized = normalizeToLF(original);
				const start = random(normalized.length);
				const oldText = normalized.slice(start, start + 1 + random(12));
				const newText = ["", "\n", "X\n", "\nY", "\r", "Z"][random(6)];
				let applied: ReturnType<typeof applyEditsToNormalizedContent>;
				try {
					applied = applyEditsToNormalizedContent(normalized, [{ oldText, newText }], "f.txt");
				} catch {
					continue; // duplicate, not found or no change
				}

				expect(normalizeToLF(applyReplacementsToOriginal(original, applied.replacements))).toBe(applied.newContent);
			}
		});
	});
}
