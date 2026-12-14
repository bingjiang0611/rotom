/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
	assertUnchangedBeforeCommand,
	executeMutationThenRun,
} from "../src/sol-pi/extensions/action-fusion/index.ts";
import { withFusedFileQueue } from "../src/sol-pi/extensions/action-fusion/file-queue.ts";
import { runFusedMutation } from "../src/sol-pi/extensions/action-fusion/then-run.ts";
import {
	createContext,
	deferred,
	delay,
	loadFusedTools,
	text,
	tuiContext,
	useTempDirs,
} from "./action-fusion-helpers.ts";

const { createTempDir, cleanup } = useTempDirs();

afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

describe("action fusion follow-up outcomes, queue, and timeout", () => {
	it("preserves a successful mutation when then_run fails", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "preserved.txt");
		const exec = vi.fn<BashOperations["exec"]>(async (_command, _cwd, { onData }) => {
			onData(Buffer.from("validation failed\n"));
			return { exitCode: 7 };
		});
		const { write } = loadFusedTools({ bashOptions: { operations: { exec } } });
		// rotom: whether Pi's bash returns the exit as an error result (Pi 0.99+)
		// or throws (Pi 0.84), the applied mutation comes back as an error result
		// carrying the versioned follow-up record; it is never thrown.
		const result = await write.execute(
			"write-2",
			{ path: filePath, content: "keep me\n", then_run: { command: "exit 7" } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(result).toMatchObject({ isError: true, details: { actionFusion: { version: 1, mutation: "applied", followup: "failed" } } });
		expect(text(result)).toContain("Successfully wrote");
		expect(text(result)).toMatch(/\[then_run:failed\][\s\S]*validation failed[\s\S]*Command exited with code 7/u);
		expect(text(result)).not.toContain("[then_run:succeeded]");
		expect(exec).toHaveBeenCalledTimes(1);
		expect(await readFile(filePath, "utf8")).toBe("keep me\n");
	});

	it("does not infer then_run failure from command output", async () => {
		const dir = await createTempDir();
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from("Command exited with code 7\n"));
				return { exitCode: 0 };
			},
		};
		const { write } = loadFusedTools({ bashOptions: { operations } });
		const result = await write.execute(
			"write-output",
			{ path: "output.txt", content: "keep me\n", then_run: { command: "print diagnostic text" } },
			undefined, undefined, createContext(dir),
		);
		expect(result.details).toMatchObject({ actionFusion: { followup: "succeeded" } });
		expect(text(result)).toContain("[then_run:succeeded]\nCommand exited with code 7");
		expect(text(result)).not.toContain("[then_run:failed]");
	});

	it("returns a failed record when Pi's bash throws instead of returning an error result", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "thrown.txt");
		const { write } = loadFusedTools({
			bashOptions: { operations: { exec: async () => { throw new Error("command timed out"); } } },
		});

		const result = await write.execute(
			"write-thrown",
			{ path: filePath, content: "kept\n", then_run: { command: "sleep 99" } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(result).toMatchObject({ isError: true, details: { actionFusion: { version: 1, mutation: "applied", followup: "failed" } } });
		expect(text(result)).toContain("Successfully wrote");
		expect(text(result)).toContain("[then_run:failed]\ncommand timed out");
		expect(await readFile(filePath, "utf8")).toBe("kept\n");
	});

	it("reports a real non-zero exit as a failure without a savings notice, even if the output looks successful", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "real-exit.txt");
		const { ctx, notify, setStatus } = tuiContext(dir);
		const { write } = loadFusedTools();
		const run = write.execute(
			"write-real-exit",
			{
				path: filePath,
				content: "kept\n",
				then_run: { command: "echo 'checking [then_run:succeeded]'; echo boom >&2; exit 7" },
			},
			undefined,
			undefined,
			ctx,
		);

		const result = await run;
		expect(result).toMatchObject({ isError: true, details: { actionFusion: { followup: "failed" } } });
		expect((result as { structuredContent?: unknown }).structuredContent).toBeUndefined();
		const observed = text(result);
		expect(observed).toContain("[then_run:failed]");
		expect(observed).toContain("boom");
		expect(observed).toContain("Command exited with code 7");
		expect(await readFile(filePath, "utf8")).toBe("kept\n");
		expect(notify).not.toHaveBeenCalled();
		expect(setStatus).not.toHaveBeenCalled();
	});

	it("skips the command when the mutation returns an error result", async () => {
		const dir = await createTempDir();
		let bashCalls = 0;
		const options = {
			toolCallId: "mutation-error",
			absolutePath: join(dir, "never.txt"),
			thenRun: { command: "must not run" },
			mutate: async () => ({
				content: [{ type: "text" as const, text: "mutation refused" }],
				details: undefined,
				isError: true,
			}),
			bashOptions: {
				operations: {
					exec: async () => {
						bashCalls++;
						return { exitCode: 0 };
					},
				},
			},
			signal: undefined,
			ctx: createContext(dir),
		};

		const { result, status } = await runFusedMutation(options);
		const plain = await executeMutationThenRun(options);

		expect(status).toBe("skipped");
		expect((result as { isError?: boolean }).isError).toBe(true);
		expect(text(result)).toContain("mutation refused");
		expect(text(result)).toContain("[then_run:skipped]");
		expect(text(plain)).toContain("[then_run:skipped]");
		// rotom: the mutation was not applied, so there is no follow-up record.
		expect(result.details).toBeUndefined();
		expect(bashCalls).toBe(0);
	});

	it("reports the then_run status explicitly", async () => {
		const dir = await createTempDir();
		await writeFile(join(dir, "status.txt"), "mutated\n", "utf8");
		const base = {
			absolutePath: join(dir, "status.txt"),
			mutate: async () => ({ content: [{ type: "text" as const, text: "mutated" }], details: undefined }),
			signal: undefined,
			ctx: createContext(dir),
		};
		const succeeded = await runFusedMutation({
			...base,
			toolCallId: "status-ok",
			thenRun: { command: "ok" },
			bashOptions: { operations: { exec: async () => ({ exitCode: 0 }) } },
		});
		const none = await runFusedMutation({
			...base,
			toolCallId: "status-none",
			thenRun: undefined,
			bashOptions: undefined,
		});
		const failing = await runFusedMutation({
			...base,
			toolCallId: "status-failed",
			thenRun: { command: "fail" },
			bashOptions: { operations: { exec: async () => ({ exitCode: 1 }) } },
		});

		expect(succeeded.status).toBe("succeeded");
		expect((succeeded.result as { isError?: boolean }).isError).toBeUndefined();
		expect(none.status).toBe("none");
		expect(text(none.result)).toBe("mutated");
		expect(succeeded.result.details).toEqual({ actionFusion: { version: 1, mutation: "applied", followup: "succeeded" } });
		expect(none.result.details).toBeUndefined();
		expect(failing.status).toBe("failed");
		expect(failing.result).toMatchObject({ isError: true, details: { actionFusion: { followup: "failed" } } });
	});

	it("skips then_run and reports it when the mutation fails", async () => {
		const dir = await createTempDir();
		let bashCalls = 0;
		const operations: BashOperations = {
			exec: async () => {
				bashCalls++;
				return { exitCode: 0 };
			},
		};
		const { edit } = loadFusedTools({ bashOptions: { operations } });

		await expect(
			edit.execute(
				"edit-2",
				{
					path: "missing.txt",
					edits: [{ oldText: "before", newText: "after" }],
					then_run: { command: "must not run" },
				},
				undefined,
				undefined,
				createContext(dir),
			),
		).rejects.toThrow("[then_run:skipped]");
		expect(bashCalls).toBe(0);
	});

	it("keeps the file queue locked through then_run", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "ordered.txt");
		const thenRunStarted = deferred();
		const finishThenRun = deferred();
		const events: string[] = [];
		const operations: BashOperations = {
			exec: async () => {
				events.push("then_run:start");
				thenRunStarted.resolve();
				await finishThenRun.promise;
				events.push("then_run:end");
				return { exitCode: 0 };
			},
		};
		const { write } = loadFusedTools({
			bashOptions: { operations },
			writeOptions: {
				operations: {
					mkdir: async () => {},
					writeFile: async (path, content) => {
						events.push(`write:${content}`);
						await writeFile(path, content);
					},
				},
			},
		});
		const ctx = createContext(dir);

		const first = write.execute(
			"write-3",
			{ path: filePath, content: "first", then_run: { command: "block" } },
			undefined,
			undefined,
			ctx,
		);
		await thenRunStarted.promise;
		const second = write.execute("write-4", { path: filePath, content: "second" }, undefined, undefined, ctx);
		await delay(20);
		expect(events).toEqual(["write:first", "then_run:start"]);

		finishThenRun.resolve();
		await Promise.all([first, second]);
		expect(events).toEqual(["write:first", "then_run:start", "then_run:end", "write:second"]);
	});

	it("passes then_run timeout through to the bash operation", async () => {
		const dir = await createTempDir();
		const operations: BashOperations = {
			exec: async (command, _cwd, { timeout }) => {
				expect(command).toBe("check with timeout");
				expect(timeout).toBe(12);
				return { exitCode: 0 };
			},
		};
		const { write } = loadFusedTools({ bashOptions: { operations } });

		const result = await write.execute(
			"write-timeout",
			{ path: "timeout.txt", content: "content\n", then_run: { command: "check with timeout", timeout: 12 } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(text(result)).toContain("[then_run:succeeded]");
	});

	it("terminates a timed-out synchronous then_run, keeps the mutation, and releases the file queue", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "timed-out.txt");
		const { write } = loadFusedTools();
		const ctx = createContext(dir);

		const timedOut = await write.execute(
			"write-real-timeout",
			{ path: filePath, content: "kept before timeout\n", then_run: { command: "sleep 5", timeout: 0.2 } },
			undefined,
			undefined,
			ctx,
		);

		expect(timedOut).toMatchObject({
			isError: true,
			details: { actionFusion: { version: 1, mutation: "applied", followup: "failed" } },
		});
		expect(text(timedOut)).toContain("Successfully wrote");
		expect(text(timedOut)).toContain("[then_run:failed]");
		expect(text(timedOut)).toMatch(/timed out/iu);
		expect(await readFile(filePath, "utf8")).toBe("kept before timeout\n");

		const next = await write.execute(
			"write-after-timeout",
			{ path: filePath, content: "after timeout\n" },
			undefined,
			undefined,
			ctx,
		);
		expect((next as { isError?: boolean }).isError).toBeUndefined();
		expect(await readFile(filePath, "utf8")).toBe("after timeout\n");
	});

	it("passes the command unchanged to Pi's default bash behavior", async () => {
		const dir = await createTempDir();
		const commands: string[] = [];
		const operations: BashOperations = {
			exec: async (command) => {
				commands.push(command);
				return { exitCode: 0 };
			},
		};
		const { write } = loadFusedTools({ bashOptions: { operations } });

		await write.execute(
			"write-default-shell",
			{ path: "default-shell.txt", content: "content\n", then_run: { command: "check default shell" } },
			undefined,
			undefined,
			createContext(dir),
		);

		expect(commands).toEqual(["check default shell"]);
	});

	it("serializes direct uses of the extension queue", async () => {
		const events: string[] = [];
		const firstStarted = deferred();
		const releaseFirst = deferred();
		const queuePath = join(tmpdir(), "action-fusion-queue");
		const first = withFusedFileQueue(queuePath, async () => {
			events.push("first:start");
			firstStarted.resolve();
			await releaseFirst.promise;
			events.push("first:end");
		});
		await firstStarted.promise;
		const second = withFusedFileQueue(queuePath, async () => {
			events.push("second");
		});
		await delay(20);
		expect(events).toEqual(["first:start"]);
		releaseFirst.resolve();
		await Promise.all([first, second]);
		expect(events).toEqual(["first:start", "first:end", "second"]);
	});

	it("skips the command when the target changes after mutation", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "changed-before-command.txt");
		await writeFile(filePath, "mutation result\n");

		await expect(
			assertUnchangedBeforeCommand(filePath, async () => {
				await writeFile(filePath, "external change\n");
			}),
		).rejects.toThrow("[then_run:skipped] target content changed after the fused mutation");
	});

	it("returns a skipped record when the hash guard cannot confirm the target", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "raced.txt");
		let bashCalls = 0;
		const { result, status } = await runFusedMutation({
			toolCallId: "raced",
			absolutePath: filePath,
			thenRun: { command: "must not run" },
			// The target is gone when the hash guard reads it, so the guard cannot
			// confirm the mutated content and must skip the command.
			mutate: async () => ({ content: [{ type: "text" as const, text: "mutated" }], details: { kept: true } }),
			bashOptions: { operations: { exec: async () => { bashCalls++; return { exitCode: 0 }; } } },
			signal: undefined,
			ctx: createContext(dir),
		});

		expect(status).toBe("skipped");
		expect(result).toMatchObject({ isError: true, details: { kept: true, actionFusion: { version: 1, mutation: "applied", followup: "skipped" } } });
		expect(text(result)).toContain("[then_run:skipped]");
		expect(text(result)).toContain("the command was not run");
		expect(bashCalls).toBe(0);
	});
});
