import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentToolCall, runToolCall } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { wrapToolDefinitions } from "../src/core/tools/tool-definition-wrapper.ts";
import { createWriteToolDefinition } from "../src/core/tools/write.ts";

describe("built-in argument preparation through Pi's tool pipeline", () => {
	let cwd: string;
	const exec = vi.fn(async () => ({ exitCode: 0 }));

	beforeEach(async () => {
		exec.mockClear();
		cwd = await mkdtemp(join(tmpdir(), "pi-builtin-tool-args-"));
		await writeFile(join(cwd, "sample.txt"), "first\nbefore\nlast\n");
	});
	afterEach(async () => rm(cwd, { recursive: true, force: true }));

	function definitions() {
		return {
			bash: createBashToolDefinition(cwd, { operations: { exec } }),
			read: createReadToolDefinition(cwd),
			write: createWriteToolDefinition(cwd),
			edit: createEditToolDefinition(cwd),
		};
	}

	function run(
		name: keyof ReturnType<typeof definitions>,
		args: AgentToolCall["arguments"],
		beforeToolCall?: Parameters<typeof runToolCall>[1]["beforeToolCall"],
		argumentsError?: string,
	) {
		const call: AgentToolCall = { type: "toolCall", id: "t1", name, arguments: args, argumentsError };
		return runToolCall(call, {
			tools: wrapToolDefinitions(Object.values(definitions())),
			context: { messages: [] },
			assistantMessage: {
				role: "assistant",
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				content: [call],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 0,
			},
			beforeToolCall,
		});
	}

	it("passes normalized and validated bash args to policy, which can still block", async () => {
		const input = Object.freeze({ cmd: "printf hello", timeout: "2", compact: true });
		const policy = vi.fn(async () => ({ block: true, reason: "denied by test policy" }));
		const outcome = await run("bash", input, policy);
		expect(outcome).toMatchObject({ isError: true, result: { details: { code: "blocked" } } });
		expect(policy).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ args: { command: "printf hello", timeout: 2, compact: true } }),
			undefined,
		);
		expect(outcome.toolCall.arguments).toEqual({ cmd: "printf hello", timeout: "2", compact: true });
		expect(exec).not.toHaveBeenCalled();

		expect((await run("bash", { command: "printf hello", ...input })).isError).toBe(false);
		expect(exec).toHaveBeenCalledExactlyOnceWith("printf hello", cwd, expect.objectContaining({ timeout: 2 }));
	});

	it("reads and writes via file_path without losing standard arguments", async () => {
		const read = await run("read", { file_path: "sample.txt", offset: 2, limit: 1 });
		expect(read.isError).toBe(false);
		expect(read.result.content[0]).toMatchObject({ text: expect.stringMatching(/^before\b/) });
		expect((await run("write", { file_path: "written.txt", content: "" })).isError).toBe(false);
		expect(await readFile(join(cwd, "written.txt"), "utf8")).toBe("");
	});

	it.each<AgentToolCall["arguments"]>([
		{ old_string: "before\n", new_string: "" },
		{ edits: [Object.freeze({ old_string: "before\n", new_string: "" })] },
		{ edits: JSON.stringify({ old_string: "before\n", new_string: "" }) },
	])("edits with an exact replacement, without mutating its input: %j", async (shape) => {
		const input = Object.freeze({ file_path: "sample.txt", ...shape });
		const original = structuredClone(input);
		const outcome = await run("edit", input);
		expect(outcome.isError).toBe(false);
		expect(await readFile(join(cwd, "sample.txt"), "utf8")).toBe("first\nlast\n");
		expect(outcome.toolCall.arguments).toEqual(original);
	});

	it("rejects read with neither path nor files before policy or execution", async () => {
		const policy = vi.fn(async () => undefined);
		const outcome = await run("read", {}, policy);
		expect(outcome).toMatchObject({ isError: true });
		expect(outcome.result.content[0]).toMatchObject({ text: expect.stringMatching(/Missing path.*path.*files/) });
		expect(exec).not.toHaveBeenCalled();
	});

	it.each<{
		name: keyof ReturnType<typeof definitions>;
		args: AgentToolCall["arguments"];
		message: RegExp;
	}>([
		{ name: "bash", args: {}, message: /command: missing/ },
		{ name: "bash", args: { shell: "printf hello" }, message: /command: missing/ },
		{ name: "bash", args: { cmd: 42 }, message: /cmd.*string/ },
		{ name: "bash", args: { cmd: "printf hello", timeout: "invalid" }, message: /timeout/ },
		{ name: "bash", args: { command: "", cmd: "printf hello" }, message: /command.*cmd/ },
		{ name: "bash", args: { command: null, cmd: "printf hello" }, message: /command.*cmd/ },
		{ name: "write", args: { file_path: "sample.txt" }, message: /content: missing/ },
		{
			name: "write",
			args: { file_path: "other.txt", path: "sample.txt", content: "bad" },
			message: /path.*file_path/,
		},
		{ name: "edit", args: { path: "sample.txt" }, message: /edits: missing/ },
		{ name: "edit", args: { path: "sample.txt", old_string: "before" }, message: /edits\.0\.newText/ },
		{ name: "edit", args: { path: "sample.txt", edits: [{ new_string: "bad" }] }, message: /edits\.0\.oldText/ },
		{
			name: "edit",
			args: { path: "sample.txt", edits: [{ old_string: "before", newText: false }] },
			message: /edits\.0\.newText.*string/,
		},
		{
			name: "edit",
			args: { path: "sample.txt", edits: JSON.stringify({ oldText: "before", newText: 123 }) },
			message: /edits\.0\.newText.*string/,
		},
		{
			name: "edit",
			args: { path: "sample.txt", edits: [{ oldText: "before", old_string: "last", newText: "bad" }] },
			message: /edits\.0\.oldText.*old_string/,
		},
		{
			name: "edit",
			args: {
				path: "sample.txt",
				edits: [{ oldText: "before", newText: "bad" }],
				old_string: "last",
				new_string: "bad",
			},
			message: /edits.*old_string/,
		},
		{
			name: "edit",
			args: { path: "sample.txt", edits: "not json", oldText: "before", newText: "bad" },
			message: /edits/,
		},
	])("rejects invalid $name input $args without running policy or executing", async ({ name, args, message }) => {
		const policy = vi.fn(async () => undefined);
		const outcome = await run(name, args, policy);
		expect(outcome).toMatchObject({ isError: true, result: { details: { code: "validation_error" } } });
		expect(outcome.result.content[0]).toMatchObject({ text: expect.stringMatching(message) });
		expect(policy).not.toHaveBeenCalled();
		expect(exec).not.toHaveBeenCalled();
		expect(await readFile(join(cwd, "sample.txt"), "utf8")).toBe("first\nbefore\nlast\n");
		await expect(readFile(join(cwd, "other.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps parser errors as errors, even when a known alias is present", async () => {
		const result = await run("bash", { command: "", cmd: "printf hello" }, undefined, "Malformed tool JSON");
		expect(result).toMatchObject({ isError: true, result: { details: { code: "validation_error" } } });
		expect(result.result.content[0]).toMatchObject({ text: expect.stringContaining("Malformed tool JSON") });
		expect(exec).not.toHaveBeenCalled();
	});

	it("does not advertise aliases in any built-in schema", () => {
		const { bash, read, write, edit } = definitions();
		expect(Object.keys(bash.parameters.properties)).toEqual(["command", "cwd", "timeout", "compact"]);
		expect(Object.keys(read.parameters.properties)).toEqual(["path", "offset", "limit", "files"]);
		expect(Object.keys(write.parameters.properties)).toEqual(["path", "content"]);
		expect(Object.keys(edit.parameters.properties)).toEqual(["path", "edits"]);
		expect(Object.keys(edit.parameters.properties.edits.items.properties)).toEqual(["oldText", "newText"]);
	});
});
