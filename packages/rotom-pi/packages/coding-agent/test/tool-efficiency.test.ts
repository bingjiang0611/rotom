import { readFileSync, rmSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { type BashToolOutput, createBashTool } from "../src/core/tools/bash.ts";
import { createEditTool } from "../src/core/tools/edit.ts";

const logs = new Set<string>();
afterEach(() => {
	for (const path of logs) rmSync(path, { force: true });
	logs.clear();
});

function shell(output: string, exitCode = 0, failure?: string) {
	return createBashTool(process.cwd(), {
		operations: {
			async exec(_command, _cwd, { onData }) {
				onData(Buffer.from(output));
				if (failure) throw new Error(failure);
				return { exitCode };
			},
		},
	});
}

function text(result: { content: { type: string; text?: string }[] }) {
	return result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

describe("compact shell output", () => {
	it("keeps the beginning and end of a real command while saving its middle", async () => {
		const result = await createBashTool(process.cwd()).execute("head-tail", { command: "seq 1 3000", compact: true });
		const data = result.structuredContent as BashToolOutput;
		if (data.full_output_path) logs.add(data.full_output_path);
		expect(data.output).toMatch(/^1\n2\n/);
		expect(data.output).toMatch(/\n2999\n3000\n?$/);
		expect(data.output).not.toMatch(/^1500$/m);
		expect(readFileSync(data.full_output_path!, "utf8")).toMatch(/^1\n[\s\S]*\n1500\n[\s\S]*\n3000\n$/);
	});

	it("folds progress only in the completed excerpt, not in the stream or raw log", async () => {
		const chunks = ["start\r", "\nzero\r", "half\r", "done\r", "\nlast"];
		const original = chunks.join("");
		const tool = createBashTool(process.cwd(), {
			operations: {
				async exec(_command, _cwd, { onData }) {
					for (const chunk of chunks) onData(Buffer.from(chunk));
					return { exitCode: 0 };
				},
			},
		});
		let streamed = "";
		const result = await tool.execute("progress", { command: "fixture", compact: true }, undefined, (update) => {
			streamed = text(update);
		});
		const data = result.structuredContent as BashToolOutput;
		if (data.full_output_path) logs.add(data.full_output_path);
		expect(streamed).toBe(original);
		expect(data.output).toBe("start\r\ndone\r\nlast");
		expect(data.truncated).toBe(true);
		expect(text(result)).toContain(data.full_output_path);
		expect(readFileSync(data.full_output_path!, "utf8")).toBe(original);
	});

	it.each([false, true])("strips split ANSI from the folded progress excerpt (compact=%s)", async (compact) => {
		const chunks = ["start\n\x1b[", "32mSTALE-FRAME\x1b[0m\r", "\x1b[32mnew\x1b[", "0m\nend\n"];
		const raw = chunks.join("");
		const tool = createBashTool(process.cwd(), {
			operations: {
				async exec(_command, _cwd, { onData }) {
					for (const chunk of chunks) onData(Buffer.from(chunk));
					return { exitCode: 0 };
				},
			},
		});
		const result = await tool.execute("ansi-progress", { command: "fixture", compact });
		const data = result.structuredContent as BashToolOutput;
		const path = result.details?.fullOutputPath;
		if (path) logs.add(path);
		expect(text(result)).toMatch(/^start\nnew\nend\n/);
		expect(text(result)).not.toMatch(/[\x1b\r]|STALE-FRAME/u);
		expect(readFileSync(path!, "utf8")).toBe(raw);
		expect(data.output).toBe(compact ? "start\nnew\nend\n" : raw);
		expect(data.truncated).toBe(compact);
	});

	it("bounds direct and programmatic output identically and preserves the complete log", async () => {
		const original = Array.from({ length: 1000 }, (_, i) => `${i}: fixture output`).join("\n");
		const result = await shell(original).execute("compact", { command: "fixture", compact: true });
		const data = result.structuredContent as BashToolOutput;
		expect(data.exit_code).toBe(0);
		expect(data.truncated).toBe(true);
		expect(data.output.split("\n")).toHaveLength(80);
		const lines = original.split("\n");
		expect(data.output).toBe([...lines.slice(0, 26), "[... output omitted ...]", ...lines.slice(-53)].join("\n"));
		expect(text(result)).toContain(data.output);
		expect(text(result)).toContain("Showing beginning and end of 1000 lines");
		expect(text(result)).toContain(data.full_output_path);
		logs.add(data.full_output_path!);
		expect(readFileSync(data.full_output_path!, "utf8")).toBe(original);
		expect(statSync(data.full_output_path!).mode & 0o077).toBe(0);
	});

	it("does not launder failed checks or discard a failure outside the excerpt", async () => {
		const original = `${"noise\n".repeat(500)}ERROR: exact failure evidence\n${"noise\n".repeat(500)}final status\n`;
		const result = await shell(original, 7).execute("failure", { command: "fixture", compact: true });
		const data = result.structuredContent as BashToolOutput;
		expect(result.isError).toBe(true);
		expect(data.exit_code).toBe(7);
		expect(text(result)).toContain("Command exited with code 7");
		expect(data.output).not.toContain("exact failure evidence");
		logs.add(data.full_output_path!);
		expect(readFileSync(data.full_output_path!, "utf8")).toBe(original);
	});

	it("enforces the byte limit without breaking UTF-8", async () => {
		const result = await shell("中文".repeat(10000)).execute("bytes", { command: "fixture", compact: true });
		const data = result.structuredContent as BashToolOutput;
		logs.add(data.full_output_path!);
		expect(Buffer.byteLength(data.output)).toBeLessThanOrEqual(8192);
		expect(data.output).not.toContain("\uFFFD");
		expect(data.truncated).toBe(true);
		expect(readFileSync(data.full_output_path!, "utf8")).toBe("中文".repeat(10000));
	});

	it.each(["", "small result\n"])("retains complete small output %j", async (original) => {
		const result = await shell(original).execute("small", { command: "fixture", compact: true });
		expect(result.structuredContent).toMatchObject({ output: original, truncated: false, exit_code: 0 });
		expect((result.structuredContent as BashToolOutput).full_output_path).toBeUndefined();
	});

	it("leaves the default programmatic contract unchanged", async () => {
		const original = "x".repeat(60000);
		const result = await shell(original).execute("default", { command: "fixture" });
		logs.add((result.details as { fullOutputPath: string }).fullOutputPath);
		expect(result.structuredContent).toMatchObject({ output: original, truncated: false });
	});

	it.each(["timeout:1", "aborted"])("retains the log for %s without claiming a completed exit", async (failure) => {
		let error: Error | undefined;
		try {
			await shell("noise\n".repeat(1000), 0, failure).execute("interrupted", { command: "fixture", compact: true });
		} catch (caught) {
			error = caught as Error;
		}
		expect(error).toBeInstanceOf(Error);
		const path = /Full output: (.+)\]/u.exec(error!.message)?.[1];
		expect(path).toBeTruthy();
		logs.add(path!);
		expect(readFileSync(path!, "utf8")).toBe("noise\n".repeat(1000));
		expect(error!.message).not.toContain("Command exited with code 0");
	});
});

describe("edit rejection receipt", () => {
	it("rejects the entire batch before writing when a later block is ambiguous", async () => {
		let writes = 0;
		const tool = createEditTool(process.cwd(), {
			operations: {
				access: async () => {},
				readFile: async () => Buffer.from("unique\nduplicate\nduplicate\n"),
				writeFile: async () => {
					writes++;
				},
			},
		});
		await expect(
			tool.execute("reject", {
				path: "fixture.txt",
				edits: [
					{ oldText: "unique", newText: "changed" },
					{ oldText: "duplicate", newText: "other" },
				],
			}),
		).rejects.toThrow(/edits\[1\][\s\S]*No edits were written by this call/u);
		expect(writes).toBe(0);
	});

	it("does not claim no write when the writer changed data and then failed", async () => {
		let contents = "old";
		const tool = createEditTool(process.cwd(), {
			operations: {
				access: async () => {},
				readFile: async () => Buffer.from(contents),
				writeFile: async (_path, next) => {
					contents = next;
					throw new Error("write acknowledgement lost");
				},
			},
		});
		await expect(
			tool.execute("unknown", { path: "fixture.txt", edits: [{ oldText: "old", newText: "new" }] }),
		).rejects.toThrow(/^write acknowledgement lost$/u);
		expect(contents).toBe("new");
	});
});
