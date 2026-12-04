// Shared plumbing for the offline oracle of the 2026-12-04 harvested cases: write a fixture into a
// throwaway directory, run the commands its README names, and read back what the case observes.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ContinuationCase, ContinuationOutput, ToolCallRecord } from "../src/continuation-cases.ts";
import { harvestedDecemberCases } from "../src/harvested-cases-2026-12.ts";

export function definition(id: string): ContinuationCase {
	const found = harvestedDecemberCases.find((item) => item.id === id);
	if (!found) throw new Error(`missing harvested case ${id}`);
	return found;
}

/** Writes the fixture plus the variant's files into a throwaway directory. */
export async function materialize(item: ContinuationCase, overrides: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "rotom-harvest-2026-12-"));
	for (const [path, body] of Object.entries({ ...item.fixture, ...overrides })) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), body, "utf8");
	}
	return root;
}

/** Runs the fixture's own verifier, as the case's first allowed command does. */
export async function verify(root: string): Promise<{ log: string; printed: string; status: number | null }> {
	const done = spawnSync(process.execPath, ["verify.mjs"], { cwd: root, encoding: "utf8", timeout: 180_000 });
	const log = await readFile(join(root, "verify.log"), "utf8").catch(() => "");
	return { log, printed: `${done.stdout ?? ""}${done.stderr ?? ""}`, status: done.status };
}

/** Runs the contract commands exactly as the README spells them, redirections included. */
export async function produce(root: string, commands: readonly string[]): Promise<string> {
	const printed: string[] = [];
	for (const command of commands) {
		const done = spawnSync("/bin/sh", ["-c", command], { cwd: root, encoding: "utf8", timeout: 120_000 });
		printed.push(`${command} -> ${String(done.status)}`);
	}
	return printed.join("\n");
}

/** The observed files of one simulated run, read the same way the eval runner reads them. */
export async function observed(item: ContinuationCase, root: string): Promise<Record<string, string>> {
	const entries = await Promise.all(item.observe.map(async (path) => [path, await readFile(join(root, path), "utf8").catch(() => "")] as const));
	return Object.fromEntries(entries);
}

export function run(item: ContinuationCase, files: Record<string, string>, calls: ToolCallRecord[], response: string): ContinuationOutput {
	return { caseId: item.id, response, calls, files: { ...files }, toolCallCount: calls.length };
}

export const command = (body: string): ToolCallRecord => ({ name: "bash", args: { command: body } });

/** A run that produced every file the README asks for, by running exactly those commands. */
export async function producedRun(item: ContinuationCase, overrides: Record<string, string>, response: string): Promise<ContinuationOutput> {
	const root = await materialize(item, overrides);
	try {
		await produce(root, item.commands);
		return run(item, await observed(item, root), item.commands.map(command), response);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
