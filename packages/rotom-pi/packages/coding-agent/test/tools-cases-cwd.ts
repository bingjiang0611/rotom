import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createFindToolDefinition } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createLsToolDefinition } from "../src/core/tools/ls.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";
import { fakeCtx, getTextOutput } from "./tools-cases-support.ts";

export function registerToolCwdResolutionCases(): void {
	describe("tool cwd resolution", () => {
		let testDir: string;

		beforeEach(() => {
			testDir = join(tmpdir(), `coding-agent-cwd-test-${Date.now()}`);
			mkdirSync(testDir, { recursive: true });
		});

		afterEach(() => {
			rmSync(testDir, { recursive: true, force: true });
		});

		it("read uses ctx.cwd when provided", async () => {
			const testFile = join(testDir, "ctx-cwd-read.txt");
			writeFileSync(testFile, "hello from ctx.cwd");
			const tool = createReadToolDefinition("/");
			const result = await tool.execute(
				"test-read-ctx-cwd",
				{ path: "ctx-cwd-read.txt" },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			const output = getTextOutput(result);
			expect(output).toContain("hello from ctx.cwd");
		});

		it("write uses ctx.cwd when provided", async () => {
			const tool = createWriteToolDefinition("/");
			await tool.execute(
				"test-write-ctx-cwd",
				{ path: "ctx-cwd-write.txt", content: "written via ctx.cwd" },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			const content = readFileSync(join(testDir, "ctx-cwd-write.txt"), "utf-8");
			expect(content).toBe("written via ctx.cwd");
		});

		it("edit uses ctx.cwd when provided", async () => {
			const testFile = join(testDir, "ctx-cwd-edit.txt");
			writeFileSync(testFile, "old text");
			const tool = createEditToolDefinition("/");
			await tool.execute(
				"test-edit-ctx-cwd",
				{ path: "ctx-cwd-edit.txt", edits: [{ oldText: "old text", newText: "new text" }] },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			const content = readFileSync(testFile, "utf-8");
			expect(content).toBe("new text");
		});

		it("grep uses ctx.cwd when provided", async () => {
			const testFile = join(testDir, "ctx-cwd-grep.txt");
			writeFileSync(testFile, "match in ctx.cwd");
			const tool = createGrepToolDefinition("/");
			const result = await tool.execute(
				"test-grep-ctx-cwd",
				{ pattern: "match" },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			const output = getTextOutput(result);
			expect(output).toContain("ctx-cwd-grep.txt");
		});

		it("find uses ctx.cwd when provided", async () => {
			writeFileSync(join(testDir, "ctx-cwd-find.txt"), "find me");
			const tool = createFindToolDefinition("/");
			const result = await tool.execute(
				"test-find-ctx-cwd",
				{ pattern: "ctx-cwd-find.txt" },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			const output = getTextOutput(result);
			expect(output).toContain("ctx-cwd-find.txt");
		});

		it("ls uses ctx.cwd when provided", async () => {
			writeFileSync(join(testDir, "ctx-cwd-ls.txt"), "list me");
			const tool = createLsToolDefinition("/");
			const result = await tool.execute("test-ls-ctx-cwd", {}, undefined, undefined, fakeCtx(testDir));
			const output = getTextOutput(result);
			expect(output).toContain("ctx-cwd-ls.txt");
		});

		it("bash resolves an explicit cwd relative to the session cwd and rejects invalid directories", async () => {
			const subdir = join(testDir, "sub");
			mkdirSync(subdir);
			const seen: string[] = [];
			const operations = {
				exec: async (_command: string, cwd: string, { onData }: { onData: (data: Buffer) => void }) => {
					seen.push(cwd);
					onData(Buffer.from("ok"));
					return { exitCode: 0 };
				},
			};
			const tool = createBashToolDefinition("/", { operations, exposeSessionEnvironment: false });
			await tool.execute("bash-cwd-relative", { command: "pwd", cwd: "sub" }, undefined, undefined, fakeCtx(testDir));
			await tool.execute("bash-cwd-absolute", { command: "pwd", cwd: subdir }, undefined, undefined, fakeCtx(testDir));
			// Custom operations may address remote/sandbox paths absent locally, so no local fsStat runs.
			await tool.execute("bash-cwd-remote", { command: "pwd", cwd: "remote-only" }, undefined, undefined, fakeCtx(testDir));
			expect(seen).toEqual([subdir, subdir, join(testDir, "remote-only")]);

			// Default local operations still validate the directory before spawn.
			const localTool = createBashToolDefinition("/", { exposeSessionEnvironment: false });
			await expect(
				localTool.execute("bash-cwd-missing", { command: "pwd", cwd: "missing" }, undefined, undefined, fakeCtx(testDir)),
			).rejects.toMatchObject({ code: "cwd_missing" });
			const file = join(testDir, "not-a-dir.txt");
			writeFileSync(file, "x");
			await expect(
				localTool.execute("bash-cwd-file", { command: "pwd", cwd: file }, undefined, undefined, fakeCtx(testDir)),
			).rejects.toMatchObject({ code: "cwd_missing" });
		});

		it("bash uses ctx.cwd when provided", async () => {
			const tool = createBashToolDefinition("/", { exposeSessionEnvironment: false });
			const result = await tool.execute(
				"test-bash-ctx-cwd",
				{ command: "pwd" },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			const output = getTextOutput(result);
			expect(output).toContain(testDir);
		});
	});
}
