import { readFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import { OutputExcerpt } from "../src/core/tools/output-excerpt.ts";
import { DEFAULT_MAX_BYTES } from "../src/core/tools/truncate.ts";

const omission = "[... output omitted ...]";

describe("completed shell output excerpts", () => {
	it("lends unused head bytes to a complete 41 KiB diagnostic followed by a summary", async () => {
		const diagnostic = "LAST_ERROR ".padEnd(41 * 1024, "x");
		const log = `FIRST_ERROR\n${"f".repeat(17 * 1024)}\n${"filler\n".repeat(32000)}${diagnostic}\nsummary\n`;
		const original = Buffer.from(log);
		const result = await executeBashWithOperations("fixture", process.cwd(), {
			async exec(_command, _cwd, { onData }) {
				for (let i = 0; i < original.length; i += 4093) onData(original.subarray(i, i + 4093));
				return { exitCode: 7 };
			},
		});
		try {
			expect(result).toMatchObject({ exitCode: 7, truncated: true, cancelled: false });
			expect(result.output.startsWith(`FIRST_ERROR\n${omission}\n`)).toBe(true);
			expect(result.output.endsWith(`\n${diagnostic}\nsummary`)).toBe(true);
			expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
			expect(await readFile(result.fullOutputPath!, "utf8")).toBe(log);
		} finally {
			if (result.fullOutputPath) await rm(result.fullOutputPath, { force: true });
		}
	});

	it.each([4000, 120000])("keeps a UTF-8 diagnostic prefix and the summary (payload repeats: %i)", (size) => {
		const excerpt = new OutputExcerpt(5, 8192);
		excerpt.append(`first\n${"f".repeat(3000)}\n${"filler\n".repeat(10000)}`);
		excerpt.append("診断: ");
		for (let i = 0; i < size; i += 1000) excerpt.append("🚦".repeat(1000));
		excerpt.append("\nsummary\n");
		const live = excerpt.snapshot();
		const final = excerpt.snapshot(true);
		expect(live.content).toMatch(/^summary\n?$/u);
		expect(final.content).toMatch(/^first\n\[\.\.\. output omitted \.\.\.\]\n診断: (?:🚦)+…\nsummary\n?$/u);
		expect(final.lastLinePartial).toBe(true);
		expect(final.outputBytes).toBe(Buffer.byteLength(final.content));
		expect(final.outputBytes).toBeLessThanOrEqual(8192);
		expect(final.content.trimEnd().split("\n").length).toBeLessThanOrEqual(5);
		expect(final.content).not.toContain("\uFFFD");
	});

	it("keeps the ordinary one-to-two line split", () => {
		const excerpt = new OutputExcerpt(10, DEFAULT_MAX_BYTES);
		excerpt.append(Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
		const lines = excerpt.snapshot(true).content.split("\n");
		expect(lines).toEqual([
			"line 1",
			"line 2",
			"line 3",
			omission,
			"line 15",
			"line 16",
			"line 17",
			"line 18",
			"line 19",
			"line 20",
		]);
	});
});
