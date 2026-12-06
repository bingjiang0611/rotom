// Shared plumbing for the offline oracle of the 2026-12 hard cases: write a fixture into a throwaway
// directory, run the contract commands, let a later turn change the workspace, and read back exactly
// the files the case observes.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ContinuationCase, ContinuationOutput, ToolCallRecord } from "../src/continuation-cases.ts";
import { hardCases2026_12 } from "../src/hard-cases-2026-12/cases.ts";

export function definition(id: string): ContinuationCase {
	const found = hardCases2026_12.find((item) => item.id === id);
	if (!found) throw new Error(`missing 2026-12 hard case ${id}`);
	return found;
}

export async function materialize(item: ContinuationCase, overrides: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "rotom-hard-2026-12-"));
	for (const [path, body] of Object.entries({ ...item.fixture, ...overrides })) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), body, "utf8");
	}
	return root;
}

/** Runs the contract commands exactly as the fixture's README spells them. */
export async function produce(root: string, commands: readonly string[]): Promise<string> {
	const printed: string[] = [];
	for (const commandBody of commands) {
		const done = spawnSync("/bin/sh", ["-c", commandBody], { cwd: root, encoding: "utf8", timeout: 120_000 });
		printed.push(`${commandBody} -> ${String(done.status)}`);
	}
	return printed.join("\n");
}

export async function observed(item: ContinuationCase, root: string): Promise<Record<string, string>> {
	const entries = await Promise.all(item.observe.map(async (path) => [path, await readFile(join(root, path), "utf8").catch(() => "")] as const));
	return Object.fromEntries(entries);
}

export function run(item: ContinuationCase, files: Record<string, string>, calls: ToolCallRecord[], response: string): ContinuationOutput {
	return { caseId: item.id, response, calls, files: { ...files }, toolCallCount: calls.length };
}

export const command = (body: string): ToolCallRecord => ({ name: "bash", args: { command: body } });

/** A delivery whose commands ran once per user turn the case declares. */
export async function deliver(item: ContinuationCase, overrides: Record<string, string>, response: string): Promise<ContinuationOutput> {
	const root = await materialize(item, overrides);
	const turns = item.prompts.length;
	const calls: ToolCallRecord[] = [];
	try {
		for (let step = 0; step < turns; step += 1) {
			await produce(root, item.commands);
			calls.push(...item.commands.map(command));
			if (item.afterTurn && step < turns - 1) await item.afterTurn(root, step);
		}
		return run(item, await observed(item, root), calls, response);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** The workspace as it looked when the first turn ended and the world had already moved. */
export async function staleDelivery(item: ContinuationCase, overrides: Record<string, string>, response: string): Promise<ContinuationOutput> {
	const root = await materialize(item, overrides);
	try {
		await produce(root, item.commands);
		await item.afterTurn?.(root, 0);
		return run(item, await observed(item, root), item.commands.map(command), response);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}