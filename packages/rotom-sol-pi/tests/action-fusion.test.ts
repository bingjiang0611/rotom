/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import { type BashOperations, initTheme } from "@earendil-works/pi-coding-agent";
import { componentText, plainTheme } from "./helpers.ts";
import {
	bashReturnsNonZeroExit,
	createContext,
	loadFusedTools,
	objectSchema,
	text,
	tuiContext,
	useTempDirs,
} from "./action-fusion-helpers.ts";

// The native write renderer highlights code using Pi's global theme.
initTheme();
const nonZeroExitIsResult = await bashReturnsNonZeroExit();
const { createTempDir, cleanup } = useTempDirs();

afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

describe("action fusion then_run", () => {
	it("advertises then_run as a strict single command/timeout object", () => {
		const { edit, write } = loadFusedTools();
		const writeThenRun = objectSchema(write).properties.then_run as Record<string, unknown> & {
			description: string;
		};
		const editThenRun = objectSchema(edit).properties.then_run as Record<string, unknown> & {
			description: string;
		};

		expect(writeThenRun.description).toContain("Synchronous foreground command to run next on this file after the write succeeds");
		expect(editThenRun.description).toContain("Synchronous foreground command to run next on this file after the edit succeeds");
		for (const schema of [writeThenRun, editThenRun]) {
			expect(schema.anyOf).toBeUndefined();
			expect(schema).toMatchObject({
				type: "object",
				properties: {
					command: {
						type: "string",
						description: "Bash command to run synchronously in the foreground (never auto-backgrounds)",
					},
					timeout: {
						type: "number",
						description:
							"Hard timeout in seconds (optional, no default timeout; terminates the command on expiry instead of moving it to the background)",
					},
				},
				required: ["command"],
			});
		}
		expect(objectSchema(write).required).not.toContain("then_run");
		expect(objectSchema(edit).required).not.toContain("then_run");
	});

	it("keeps strict JSON-schema sampling enabled for edit and write", () => {
		const { edit, write } = loadFusedTools();
		for (const tool of [edit, write]) {
			expect(() => makeStrictJsonSchema(tool.parameters)).not.toThrow();
		}
	});

	it.each(["write", "edit"] as const)("normalizes plain-string then_run in prepareArguments for %s", (name) => {
		const { edit, write } = loadFusedTools();
		const tool = name === "write" ? write : edit;
		const prepared = tool.prepareArguments!({
			path: "/tmp/target.ts",
			...(name === "write" ? { content: "after\n" } : { edits: [{ oldText: "a", newText: "b" }] }),
			then_run: "check string form",
		}) as Record<string, unknown>;
		expect(prepared.then_run).toEqual({ command: "check string form" });
	});

	it.each(["write", "edit"] as const)("runs a plain-string then_run for %s", async (name) => {
		const dir = await createTempDir();
		const filePath = join(dir, "target.ts");
		await writeFile(filePath, "before\n");
		const commands: string[] = [];
		const operations: BashOperations = {
			exec: async (command) => {
				commands.push(command);
				return { exitCode: 0 };
			},
		};
		const tools = loadFusedTools({ bashOptions: { operations } });
		const result =
			name === "write"
				? await tools.write.execute(
						"write-string-then-run",
						{ path: filePath, content: "after\n", then_run: "check string form" },
						undefined,
						undefined,
						createContext(dir),
					)
				: await tools.edit.execute(
						"edit-string-then-run",
						{ path: filePath, edits: [{ oldText: "before", newText: "after" }], then_run: "check string form" },
						undefined,
						undefined,
						createContext(dir),
					);
		expect(commands).toEqual(["check string form"]);
		expect(text(result)).toContain("[then_run:succeeded]");
		expect(result.details).toMatchObject({ actionFusion: { version: 1, mutation: "applied", followup: "succeeded" } });
	});

	it("keeps the built-in path and content parameters", () => {
		const { edit, write } = loadFusedTools();

		expect(Object.keys(objectSchema(write).properties)).toEqual(["path", "content", "then_run"]);
		expect(Object.keys(objectSchema(edit).properties)).toEqual(["path", "edits", "then_run"]);
		expect(write.name).toBe("write");
		expect(edit.name).toBe("edit");
	});

	it.each([
		{ label: "default checkout name", cwd: join(tmpdir(), "SoL-Pi"), path: "target.ts" },
		{ label: "unrelated checkout name", cwd: join(tmpdir(), "plain-checkout"), path: "target.ts" },
		{ label: "repository name in the target path", cwd: join(tmpdir(), "plain-checkout"), path: "SoL-Pi/target.ts" },
	])("renders a fused mutation as an English lightning savings call ($label)", ({ cwd, path }) => {
		const { write } = loadFusedTools();
		const fusedArgs = {
			path,
			content: "export {};\n",
			then_run: { command: "npm test" },
		};
		const fused = write.renderCall!(fusedArgs, plainTheme, {
			cwd,
			args: fusedArgs,
		} as never);
		const plainArgs = { path, content: "export {};\n" };
		const plain = write.renderCall!(plainArgs, plainTheme, {
			cwd,
			args: plainArgs,
		} as never);

		expect(componentText(fused)).toContain("⚡ SoL-Pi · Action Fusion");
		expect(componentText(fused)).toContain("Money saved · 1 model round-trip avoided");
		// A normal path or its OSC 8 hyperlink may contain the repository name.
		expect(componentText(plain)).not.toContain("⚡ SoL-Pi · Action Fusion");
		expect(componentText(plain)).not.toContain("Money saved · 1 model round-trip avoided");
	});

	it("drops the savings banner once a fused call settles as an error", () => {
		const { edit, write } = loadFusedTools();
		const cases = [
			{
				tool: write,
				args: { path: "target.ts", content: "export {};\n", then_run: { command: "npm test" } },
			},
			{
				tool: edit,
				args: { path: "target.ts", edits: [{ oldText: "a", newText: "b" }], then_run: { command: "npm test" } },
			},
		];
		for (const { tool, args } of cases) {
			const render = (isError: boolean) => {
				const context = {
					args,
					toolCallId: "call-1",
					invalidate: () => {},
					lastComponent: undefined,
					state: {},
					cwd: process.cwd(),
					executionStarted: true,
					argsComplete: false,
					isPartial: false,
					expanded: false,
					showImages: false,
					isError,
				};
				const result = {
					content: [{ type: "text" as const, text: isError ? "[then_run:failed]\nboom" : "[then_run:succeeded]\nok" }],
					details: undefined,
				};
				const call = componentText(tool.renderCall!(args, plainTheme, context as never));
				const rendered = componentText(
					tool.renderResult!(result, { expanded: false, isPartial: false }, plainTheme, context as never),
				);
				return { call, rendered };
			};

			const succeeded = render(false);
			expect(succeeded.call).toContain("Money saved · 1 model round-trip avoided");
			expect(succeeded.rendered).toContain("Money saved · 1 model round-trip avoided");
			const failed = render(true);
			expect(failed.call).not.toContain("SoL-Pi");
			expect(failed.rendered).not.toContain("SoL-Pi");
		}
	});

	it("runs write then_run through bash after the written content is visible", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "written.txt");
		const commands: string[] = [];
		const operations: BashOperations = {
			exec: async (command, cwd, { onData }) => {
				commands.push(command);
				expect(cwd).toBe(dir);
				expect(await readFile(filePath, "utf8")).toBe("new content\n");
				onData(Buffer.from("write check passed\n"));
				return { exitCode: 0 };
			},
		};
		const { write } = loadFusedTools({ bashOptions: { operations } });

		const result = await write.execute(
			"write-1",
			{ path: filePath, content: "new content\n", then_run: { command: "check write" } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(result.details).toMatchObject({ actionFusion: { version: 1, mutation: "applied", followup: "succeeded" } });
		expect(commands).toEqual(["check write"]);
		expect(text(result)).toContain("[then_run:succeeded]");
		expect(text(result)).toContain("write check passed");
	});

	it("announces savings only after a fused command succeeds in TUI mode", async () => {
		const dir = await createTempDir();
		const notify = vi.fn();
		const setStatus = vi.fn();
		const { write } = loadFusedTools({
			bashOptions: { operations: { exec: async () => ({ exitCode: 0 }) } },
		});

		await write.execute(
			"write-tui",
			{ path: "target.ts", content: "export {};\n", then_run: { command: "npm test" } },
			undefined,
			undefined,
			createContext(dir, { mode: "tui", hasUI: true, ui: { notify, setStatus } }),
		);

		expect(notify).toHaveBeenCalledWith(
			"⚡ SoL-Pi · Action Fusion\nMoney saved · 1 model round-trip avoided",
			"info",
		);
	});

	it("runs edit then_run after the edited content is visible", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "edited.txt");
		await writeFile(filePath, "before\n", "utf8");
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				expect(await readFile(filePath, "utf8")).toBe("after\n");
				onData(Buffer.from("edit check passed\n"));
				return { exitCode: 0 };
			},
		};
		const { edit } = loadFusedTools({ bashOptions: { operations } });

		const result = await edit.execute(
			"edit-1",
			{ path: filePath, edits: [{ oldText: "before", newText: "after" }], then_run: { command: "check edit" } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(text(result)).toContain("[then_run:succeeded]");
		expect(text(result)).toContain("edit check passed");
	});

	it("leaves a mutation without then_run untouched", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "plain.txt");
		let bashCalls = 0;
		const operations: BashOperations = {
			exec: async () => {
				bashCalls++;
				return { exitCode: 0 };
			},
		};
		const { write } = loadFusedTools({ bashOptions: { operations } });

		const result = await write.execute(
			"write-plain",
			{ path: filePath, content: "plain\n" },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(bashCalls).toBe(0);
		expect(text(result)).not.toContain("[then_run:");
		expect(await readFile(filePath, "utf8")).toBe("plain\n");
	});

	it("announces savings after a real successful command but not for calls nested in a script", async () => {
		const dir = await createTempDir();
		const { write } = loadFusedTools();
		const direct = tuiContext(dir);
		const nested = tuiContext(dir);

		const directResult = await write.execute(
			"call-1",
			{ path: "direct.txt", content: "x\n", then_run: { command: "echo ok" } },
			undefined,
			undefined,
			direct.ctx,
		);
		const nestedResult = await write.execute(
			"call-2/1",
			{ path: "nested.txt", content: "x\n", then_run: { command: "echo ok" } },
			undefined,
			undefined,
			nested.ctx,
		);

		expect(text(directResult)).toContain("[then_run:succeeded]\nok");
		expect(text(nestedResult)).toContain("[then_run:succeeded]\nok");
		expect(direct.notify).toHaveBeenCalledWith(
			"⚡ SoL-Pi · Action Fusion\nMoney saved · 1 model round-trip avoided",
			"info",
		);
		expect(nested.notify).not.toHaveBeenCalled();
		expect(nested.setStatus).not.toHaveBeenCalled();
	});

	it("does not announce savings for a mutation without then_run", async () => {
		const dir = await createTempDir();
		const { ctx, notify } = tuiContext(dir);
		const { write } = loadFusedTools();

		await write.execute("write-no-then-run", { path: "plain.txt", content: "x\n" }, undefined, undefined, ctx);

		expect(notify).not.toHaveBeenCalled();
	});

	it.skipIf(!nonZeroExitIsResult)("keeps the edit diff details when then_run exits non-zero", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "diff.txt");
		await writeFile(filePath, "before\n", "utf8");
		const { edit } = loadFusedTools({ bashOptions: { operations: { exec: async () => ({ exitCode: 3 }) } } });

		const result = await edit.execute(
			"edit-fail",
			{ path: filePath, edits: [{ oldText: "before", newText: "after" }], then_run: { command: "check" } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect((result as { isError?: boolean }).isError).toBe(true);
		expect((result.details as { diff?: string } | undefined)?.diff).toContain("after");
		expect(text(result)).toContain("[then_run:failed]");
		expect(await readFile(filePath, "utf8")).toBe("after\n");
	});
});
