import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { createFindToolDefinition } from "../src/core/tools/find.ts";
import { createGrepToolDefinition } from "../src/core/tools/grep.ts";
import { createLsToolDefinition } from "../src/core/tools/ls.ts";
import { createReadToolDefinition } from "../src/core/tools/read.ts";
import { fakeCtx } from "./tools-cases-support.ts";

export function registerToolPathProbeCases(): void {
	describe("tool path probes with custom operations", () => {
		let testDir: string;

		beforeEach(() => {
			testDir = mkdtempSync(join(tmpdir(), "coding-agent-unicode-spaces-"));
		});

		afterEach(() => {
			rmSync(testDir, { recursive: true, force: true });
		});

		it("asks custom operations as methods of their object", async () => {
			const operations = {
				root: join(testDir, "my dir"),
				exists(path: string) {
					return this.root === path;
				},
				async access(path: string) {
					if (path !== this.root) throw Object.assign(new Error("missing"), { code: "ENOENT" });
				},
				readdir: () => [],
				stat: () => ({ isDirectory: () => true }),
				glob: () => [],
				readFile: async () => Buffer.from("before"),
				writeFile: async () => {},
			};
			for (const path of ["my dir", "my\u00A0dir"]) {
				await createReadToolDefinition(testDir, { operations }).execute(
					"x",
					{ path },
					undefined,
					undefined,
					fakeCtx(testDir),
				);
				await createEditToolDefinition(testDir, { operations }).execute(
					"x",
					{ path, edits: [{ oldText: "before", newText: "after" }] },
					undefined,
					undefined,
					fakeCtx(testDir),
				);
				await createLsToolDefinition(testDir, { operations }).execute(
					"x",
					{ path },
					undefined,
					undefined,
					fakeCtx(testDir),
				);
				await createFindToolDefinition(testDir, { operations }).execute(
					"x",
					{ pattern: "*", path },
					undefined,
					undefined,
					fakeCtx(testDir),
				);
			}
		});

		it("asks once about a path with a single spelling", async () => {
			writeFileSync(join(testDir, "a"), "before");
			const checks: string[] = [];
			const check = (path: string) => {
				checks.push(path);
				return true;
			};
			const operations = {
				exists: check,
				access: async (path: string) => {
					check(path);
				},
				readdir: () => [],
				stat: () => ({ isDirectory: () => true }),
				glob: () => [],
				readFile: async () => Buffer.from("before"),
				writeFile: async () => {},
			};
			const runs: [string, () => Promise<unknown>][] = [
				[
					"a",
					() =>
						createReadToolDefinition(testDir, { operations }).execute(
							"x",
							{ path: "a" },
							undefined,
							undefined,
							fakeCtx(testDir),
						),
				],
				[
					"a",
					() =>
						createEditToolDefinition(testDir, { operations }).execute(
							"x",
							{
								path: "a",
								edits: [{ oldText: "before", newText: "after" }],
							},
							undefined,
							undefined,
							fakeCtx(testDir),
						),
				],
				[
					".",
					() =>
						createLsToolDefinition(testDir, { operations }).execute(
							"x",
							{ path: "." },
							undefined,
							undefined,
							fakeCtx(testDir),
						),
				],
				[
					".",
					() =>
						createFindToolDefinition(testDir, { operations }).execute(
							"x",
							{ pattern: "*", path: "." },
							undefined,
							undefined,
							fakeCtx(testDir),
						),
				],
				[
					".",
					() =>
						createGrepToolDefinition(testDir, { operations: { isDirectory: check } }).execute(
							"x",
							{ pattern: "before", path: "." },
							undefined,
							undefined,
							fakeCtx(testDir),
						),
				],
			];
			for (const [path, run] of runs) {
				checks.length = 0;
				await run();
				expect(checks).toEqual([join(testDir, path)]);
			}
		});

		it("a found spelling's probe answers for the tool: one check per spelling", async () => {
			const asked: string[] = [];
			const plain = join(testDir, "my notes.md");
			const edit = createEditToolDefinition(testDir, {
				operations: {
					access: async (path) => {
						asked.push(path);
						if (path !== plain) throw Object.assign(new Error("missing"), { code: "ENOENT" });
					},
					readFile: async () => Buffer.from("before"),
					writeFile: async () => {},
				},
			});
			await edit.execute(
				"x",
				{ path: "my\u00A0notes.md", edits: [{ oldText: "before", newText: "after" }] },
				undefined,
				undefined,
				fakeCtx(testDir),
			);
			expect(asked).toEqual([join(testDir, "my\u00A0notes.md"), plain]);
		});

		describe("an aborted lookup", () => {
			const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });

			it("asks nothing once aborted", async () => {
				const asked: string[] = [];
				const edit = createEditToolDefinition(testDir, {
					operations: {
						access: async (path) => {
							asked.push(path);
							throw missing();
						},
						readFile: async () => Buffer.from(""),
						writeFile: async () => {},
					},
				});
				await expect(
					edit.execute(
						"x",
						{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
						AbortSignal.abort(),
						undefined,
						fakeCtx(testDir),
					),
				).rejects.toThrow(/aborted/i);
				expect(asked).toEqual([]);
			});

			it("asks about no further spelling after an abort", async () => {
				const asked: string[] = [];
				const controller = new AbortController();
				const edit = createEditToolDefinition(testDir, {
					operations: {
						access: async (path) => {
							asked.push(path);
							controller.abort();
							throw missing();
						},
						readFile: async () => Buffer.from(""),
						writeFile: async () => {},
					},
				});
				await expect(
					edit.execute(
						"x",
						{ path: "meeting\u3000notes.md", edits: [{ oldText: "a", newText: "b" }] },
						controller.signal,
						undefined,
						fakeCtx(testDir),
					),
				).rejects.toThrow(/aborted/i);
				expect(asked).toEqual([join(testDir, "meeting\u3000notes.md")]);
			});
		});
	});
}
