import { stripVTControlCharacters } from "node:util";
import type { TUI } from "@earendil-works/pi-tui";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "../src/core/extensions/types.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createTinyBmp1x1Red24bpp, getTextOutput, readTool } from "./tools-cases-support.ts";

export function registerReadToolCases(): void {
	describe("read tool", () => {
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

		it("should read file contents that fit within limits", async () => {
			const testFile = join(testDir, "test.txt");
			const content = "Hello, world!\nLine 2\nLine 3";
			writeFileSync(testFile, content);

			const result = await readTool.execute("test-call-1", { path: testFile });

			expect(getTextOutput(result)).toBe(content);
			// No truncation message since file fits within limits
			expect(getTextOutput(result)).not.toContain("Use offset=");
			expect(result.details).toBeUndefined();
			expect(result.structuredContent).toBe(content);
		});

		it("should handle non-existent files", async () => {
			const testFile = join(testDir, "nonexistent.txt");

			await expect(readTool.execute("test-call-2", { path: testFile })).rejects.toThrow(/ENOENT|not found/i);
		});

		it("should truncate files exceeding line limit", async () => {
			const testFile = join(testDir, "large.txt");
			const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-3", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("Line 1");
			expect(output).toContain("Line 2000");
			expect(output).not.toContain("Line 2001");
			expect(output).toContain("[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]");
		});

		it("should truncate when byte limit exceeded", async () => {
			const testFile = join(testDir, "large-bytes.txt");
			// Create file that exceeds 50KB byte limit but has fewer than 2000 lines
			const lines = Array.from({ length: 500 }, (_, i) => `Line ${i + 1}: ${"x".repeat(200)}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-4", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("Line 1:");
			// Should show byte limit message
			expect(output).toMatch(/\[Showing lines 1-\d+ of 500 \(.* limit\)\. Use offset=\d+ to continue\.\]/);
		});

		it("should handle offset parameter", async () => {
			const testFile = join(testDir, "offset-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-5", { path: testFile, offset: 51 });
			const output = getTextOutput(result);

			expect(output).not.toContain("Line 50");
			expect(output).toContain("Line 51");
			expect(output).toContain("Line 100");
			// No truncation message since file fits within limits
			expect(output).not.toContain("Use offset=");
		});

		it("should handle limit parameter", async () => {
			const testFile = join(testDir, "limit-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-6", { path: testFile, limit: 10 });
			const output = getTextOutput(result);

			expect(output).toContain("Line 1");
			expect(output).toContain("Line 10");
			expect(output).not.toContain("Line 11");
			expect(output).toContain("[90 more lines in file. Use offset=11 to continue.]");
		});

		it("should handle offset + limit together", async () => {
			const testFile = join(testDir, "offset-limit-test.txt");
			const lines = Array.from({ length: 100 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-7", {
				path: testFile,
				offset: 41,
				limit: 20,
			});
			const output = getTextOutput(result);

			expect(output).not.toContain("Line 40");
			expect(output).toContain("Line 41");
			expect(output).toContain("Line 60");
			expect(output).not.toContain("Line 61");
			expect(output).toContain("[40 more lines in file. Use offset=61 to continue.]");
		});

		it("should show error when offset is beyond file length", async () => {
			const testFile = join(testDir, "short.txt");
			writeFileSync(testFile, "Line 1\nLine 2\nLine 3");

			await expect(readTool.execute("test-call-8", { path: testFile, offset: 100 })).rejects.toThrow(
				/Offset 100 is beyond end of file \(3 lines total\)/,
			);
		});

		it("should include truncation details when truncated", async () => {
			const testFile = join(testDir, "large-file.txt");
			const lines = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`);
			writeFileSync(testFile, lines.join("\n"));

			const result = await readTool.execute("test-call-9", { path: testFile });

			expect(result.details).toBeDefined();
			expect(result.details?.truncation).toBeDefined();
			expect(result.details?.truncation?.truncated).toBe(true);
			expect(result.details?.truncation?.truncatedBy).toBe("lines");
			expect(result.details?.truncation?.totalLines).toBe(2500);
			expect(result.details?.truncation?.outputLines).toBe(2000);
		});

		it("should detect image MIME type from file magic (not extension)", async () => {
			const png1x1Base64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
			const pngBuffer = Buffer.from(png1x1Base64, "base64");

			const testFile = join(testDir, "image.txt");
			writeFileSync(testFile, pngBuffer);

			const result = await readTool.execute("test-call-img-1", { path: testFile });

			expect(result.content[0]?.type).toBe("text");
			expect(getTextOutput(result)).toContain(`Read image file ${testFile} [image/png]`);

			const imageBlock = result.content.find(
				(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
			);
			expect(imageBlock).toBeDefined();
			expect(imageBlock?.mimeType).toBe("image/png");
			expect(typeof imageBlock?.data).toBe("string");
			expect((imageBlock?.data ?? "").length).toBeGreaterThan(0);
			// Programmatic callers get the same image as a block. https://github.com/earendil-works/pi/issues/10251
			expect(result.structuredContent).toEqual({
				type: "image",
				data: imageBlock?.data,
				mimeType: "image/png",
				note: getTextOutput(result),
			});
		});

		it("should keep a text-only model's image warning out of what the model gets", async () => {
			const png1x1Base64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
			const testFile = join(testDir, "text-model.png");
			writeFileSync(testFile, Buffer.from(png1x1Base64, "base64"));
			const ctx = { cwd: testDir, model: { id: "text-only", input: ["text"] } } as unknown as ExtensionToolContext;

			const result = await createReadToolDefinition(testDir).execute(
				"test-call-img-text-model",
				{ path: testFile },
				undefined,
				undefined,
				ctx,
			);

			// The result is replayed after a switch to a vision model, so it keeps the image and no
			// note saying the model cannot see it; pi-ai replaces the image per request instead.
			expect(getTextOutput(result)).toBe(`Read image file ${testFile} [image/png]`);
			expect(result.content.some((c) => c.type === "image")).toBe(true);

			// The user still sees the warning, collapsed and expanded.
			initTheme("dark");
			const component = new ToolExecutionComponent(
				"read",
				"test-call-img-text-model",
				{ path: testFile },
				{},
				createReadToolDefinition(testDir),
				// SAFETY: ToolExecutionComponent only calls ui.requestRender(), which this stub implements.
				{ requestRender() {} } as TUI,
				testDir,
			);
			component.updateResult({ ...result, isError: false });
			const warning = "[text-only does not support images; it saw a placeholder instead]";
			expect(stripVTControlCharacters(component.render(120).join("\n"))).toContain(warning);
			component.setExpanded(true);
			expect(stripVTControlCharacters(component.render(120).join("\n"))).toContain(warning);
		});

		it("propagates imageUnsupportedByModel and structuredContent for batch image reads", async () => {
			const png1x1Base64 =
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
			const first = join(testDir, "batch-one.png");
			const second = join(testDir, "batch-two.png");
			writeFileSync(first, Buffer.from(png1x1Base64, "base64"));
			writeFileSync(second, Buffer.from(png1x1Base64, "base64"));
			const ctx = { cwd: testDir, model: { id: "text-only", input: ["text"] } } as unknown as ExtensionToolContext;
			const tool = createReadToolDefinition(testDir);

			const result = await tool.execute("batch-image", { files: [{ path: first }] }, undefined, undefined, ctx);
			expect(result.details).toEqual({ imageUnsupportedByModel: "text-only" });
			expect(result.structuredContent).toMatchObject({ type: "image", mimeType: "image/png" });

			await expect(
				tool.execute("batch-two-images", { files: [{ path: first }, { path: second }] }, undefined, undefined, ctx),
			).rejects.toThrow(/at most one image/u);
		});

		it("batch reads multiple file slices with headers in one call", async () => {
			const fileA = join(testDir, "batch-a.txt");
			const fileB = join(testDir, "batch-b.txt");
			writeFileSync(fileA, Array.from({ length: 20 }, (_, i) => `A${i + 1}`).join("\n"));
			writeFileSync(fileB, Array.from({ length: 20 }, (_, i) => `B${i + 1}`).join("\n"));

			const result = await readTool.execute("batch-read-1", {
				files: [
					{ path: fileA, offset: 2, limit: 3 },
					{ path: fileB, offset: 10, limit: 2 },
				],
			});
			const output = getTextOutput(result);
			expect(output).toContain(`## ${fileA} (offset=2, limit=3)`);
			expect(output).toContain("A2\nA3\nA4");
			expect(output).not.toContain("A5");
			expect(output).toContain(`## ${fileB} (offset=10, limit=2)`);
			expect(output).toContain("B10\nB11");
			expect(output).not.toContain("B12");
			expect(result.structuredContent).toBe(output);
		});

		it("batch reads keep the combined output bounded and report per-file errors", async () => {
			const files = Array.from({ length: 5 }, (_, i) => {
				const path = join(testDir, `bound-${i}.txt`);
				writeFileSync(path, Array.from({ length: 1500 }, (_, line) => `${i}:${line}:${"x".repeat(40)}`).join("\n"));
				return { path };
			});
			const missing = join(testDir, "missing-batch.txt");
			const result = await readTool.execute("batch-read-2", {
				files: [...files, { path: missing }],
			});
			const output = getTextOutput(result);
			expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(50 * 1024);
			expect(output).toContain("## ");
			expect(output).toMatch(/Batch output budget reached/);
			expect(output).not.toContain("## " + missing);
		});

		it("batch reads report a missing file inline without dropping valid slices", async () => {
			const valid = join(testDir, "valid-batch.txt");
			writeFileSync(valid, "valid content\n");
			const missing = join(testDir, "missing-slice.txt");
			const result = await readTool.execute("batch-read-3", {
				files: [{ path: valid }, { path: missing }],
			});
			const output = getTextOutput(result);
			expect(output).toContain("valid content");
			expect(output).toContain(`## ${missing}`);
			expect(output).toContain("[Error reading file:");
			expect(output).toMatch(/ENOENT|not found/i);
		});

		it("rejects files combined with path and enforces the batch size limits", async () => {
			const fileA = join(testDir, "limit-a.txt");
			writeFileSync(fileA, "A");
			await expect(
				readTool.execute("batch-read-4", { path: fileA, files: [{ path: fileA }] }),
			).rejects.toThrow(/either path or files/);
			await expect(readTool.execute("batch-read-5", { files: [] })).rejects.toThrow(/1-8 entries/);
			await expect(
				readTool.execute("batch-read-6", {
					files: Array.from({ length: 9 }, () => ({ path: fileA })),
				}),
			).rejects.toThrow(/1-8 entries/);
			for (const limit of [0, -1, 1.5]) {
				await expect(
					readTool.execute(`batch-read-invalid-limit-${limit}`, { files: [{ path: fileA, limit }] }),
				).rejects.toThrow(/positive integer/);
			}
		});

		it("batch reads charge omitted/truncated notices against the strict byte budget", async () => {
			const files = Array.from({ length: 4 }, (_, i) => {
				const path = join(testDir, `strict-bound-${i}.txt`);
				writeFileSync(path, `${i}:${Array.from({ length: 700 }, (_, line) => `${line}:${"y".repeat(90)}`).join("\n")}`);
				return { path };
			});
			const result = await readTool.execute("batch-read-strict", { files });
			const output = getTextOutput(result);
			expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(50 * 1024);
			expect(output.split("\n").length).toBeLessThanOrEqual(2000);
			expect(output).toMatch(/Batch output budget reached/);
		});

		it("should read BMP files from disk as PNG image attachments", async () => {
			const testFile = join(testDir, "image.bmp");
			writeFileSync(testFile, createTinyBmp1x1Red24bpp());

			const result = await readTool.execute("test-call-img-bmp", { path: testFile });

			expect(result.content[0]?.type).toBe("text");
			expect(getTextOutput(result)).toContain(`Read image file ${testFile} [image/png]`);
			expect(getTextOutput(result)).toContain("[Image converted from image/bmp to image/png.]");

			const imageBlock = result.content.find(
				(c): c is { type: "image"; mimeType: string; data: string } => c.type === "image",
			);
			expect(imageBlock).toBeDefined();
			expect(imageBlock?.mimeType).toBe("image/png");
			expect(Buffer.from(imageBlock?.data ?? "", "base64")[0]).toBe(0x89);
		});

		it("should treat files with image extension but non-image content as text", async () => {
			const testFile = join(testDir, "not-an-image.png");
			writeFileSync(testFile, "definitely not a png");

			const result = await readTool.execute("test-call-img-2", { path: testFile });
			const output = getTextOutput(result);

			expect(output).toContain("definitely not a png");
			expect(result.content.some((c: any) => c.type === "image")).toBe(false);
		});
	});
}
