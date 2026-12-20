import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BashOperations, createBashTool } from "../src/core/tools/bash.ts";

describe("bash raw output behind a cleaned excerpt", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-bash-raw-"));
		vi.stubEnv("TMPDIR", dir);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	function run(exec: BashOperations["exec"], compact = true) {
		return createBashTool(dir, { operations: { exec } }).execute("raw-output", {
			command: "fixture",
			compact,
		});
	}

	function print(chunks: Buffer[], compact = true) {
		return run(async (_command, _cwd, { onData }) => {
			for (const chunk of chunks) onData(chunk);
			return { exitCode: 0 };
		}, compact);
	}

	it.each([
		["short ANSI-only change", "\x1b[31mshort\x1b[0m\n", "short\n"],
		["short binary control", "ab\0cd\n", "abcd\n"],
		["UTF-8 BOM", "\uFEFFshort\n", "short\n"],
		["trailing bare CR", "done\r", "done"],
		["raw byte limit", `${"\x1b[31m\x1b[0m".repeat(1500)}done\n`, "done\n"],
	])("offers a raw file and marks compact incomplete for %s", async (_name, raw, cleaned) => {
		const result = await print([Buffer.from(raw)]);
		const path = result.details?.fullOutputPath;
		expect(path).toBeDefined();
		expect(readFileSync(path!)).toEqual(Buffer.from(raw));
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`Full output: ${path}`) });
		expect(result.structuredContent).toMatchObject({ output: cleaned, truncated: true, full_output_path: path });
	});

	it("does not lose split UTF-8 or ANSI/CR redraw bytes when the producer reuses its buffer", async () => {
		const raw = Buffer.from("start\r\n\x1b[32m旧\x1b[0m\r\x1b[32m完成\x1b[0m\r");
		const result = await run(async (_command, _cwd, { onData }) => {
			const byte = Buffer.alloc(1);
			for (const value of raw) {
				byte[0] = value;
				onData(byte);
			}
			byte[0] = 0;
			return { exitCode: 0 };
		});
		expect(result.structuredContent).toMatchObject({ output: "start\r\n完成", truncated: true });
		expect(readFileSync(result.details!.fullOutputPath!).equals(raw)).toBe(true);
	});

	it("preserves reused buffer bytes before and after the spool starts", async () => {
		const raw = Buffer.from("a".repeat(4096) + "b".repeat(4096) + "c".repeat(4096) + "d".repeat(4096));
		const result = await run(async (_command, _cwd, { onData }) => {
			const block = Buffer.alloc(4096);
			for (const value of "abcd") onData(block.fill(value));
			block.fill(0);
			return { exitCode: 0 };
		});
		expect(readFileSync(result.details!.fullOutputPath!).equals(raw)).toBe(true);
	});

	it("leaves plain short output (including split CRLF) intact without a log", async () => {
		const result = await print([Buffer.from("plain\r"), Buffer.from("\nnext\n")]);
		expect(result.content).toEqual([{ type: "text", text: "plain\r\nnext\n" }]);
		expect(result.structuredContent).toMatchObject({ output: "plain\r\nnext\n", truncated: false });
		expect(result.details).toBeUndefined();
	});

	it("keeps non-compact structured output complete while advertising the raw log to the model", async () => {
		const raw = "ab\0cd\n";
		const result = await print([Buffer.from(raw)], false);
		expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/^abcd\n/) });
		expect(result.structuredContent).toMatchObject({ output: raw, truncated: false });
		expect(readFileSync(result.details!.fullOutputPath!)).toEqual(Buffer.from(raw));
	});

	it("does not promise a file or complete compact output when saving fails", async () => {
		vi.stubEnv("TMPDIR", join(dir, "missing"));
		const result = await print([Buffer.from("\x1b[31mshort\x1b[0m\n")]);
		expect(result.content[0]).toMatchObject({
			text: expect.stringMatching(/Could not save the full output: .*ENOENT/),
		});
		expect(result.details?.fullOutputPath).toBeUndefined();
		expect(result.details?.fullOutputError).toContain("ENOENT");
		expect(result.structuredContent).toMatchObject({
			output: "short\n",
			truncated: true,
			full_output_error: expect.stringContaining("ENOENT"),
		});
		expect(result.structuredContent).not.toHaveProperty("full_output_path");
	});

	it("keeps a handoff error intact and does not spool a discarded short excerpt", async () => {
		const handoff = new Error("handoff fixture");
		await expect(
			run(async (_command, _cwd, { onData }) => {
				onData(Buffer.from("\x1b[32mworking\x1b[0m\r"));
				throw handoff;
			}),
		).rejects.toBe(handoff);
		expect(readdirSync(dir)).toEqual([]);
	});
});
