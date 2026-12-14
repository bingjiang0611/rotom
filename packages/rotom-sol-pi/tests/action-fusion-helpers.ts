/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import {
	createBashToolDefinition,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
	type ActionFusionOptions,
	createActionFusionExtension,
} from "../src/sol-pi/extensions/action-fusion/index.ts";
import { fakeToolContext, type ToolExecuteContext } from "./helpers.ts";

export function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((promiseResolve) => {
		resolve = promiseResolve;
	});
	return { promise, resolve };
}

export function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

export type ObjectSchema = { properties: Record<string, unknown>; required?: string[] };
export type FusedTools = { edit: ToolDefinition; write: ToolDefinition };

export function objectSchema(tool: ToolDefinition): ObjectSchema {
	return tool.parameters as unknown as ObjectSchema;
}

export function loadFusedTools(options?: ActionFusionOptions): FusedTools {
	const registered = new Map<string, ToolDefinition>();
	const pi = {
		registerTool: (tool: ToolDefinition) => registered.set(tool.name, tool),
	} as unknown as ExtensionAPI;
	createActionFusionExtension(options)(pi);
	const edit = registered.get("edit");
	const write = registered.get("write");
	if (!edit || !write) throw new Error("action fusion did not register edit and write");
	return { edit, write };
}

export function createContext(cwd: string, overrides: Record<string, unknown> = {}): ToolExecuteContext {
	return fakeToolContext(cwd, { cwd, ...overrides });
}

export function tuiContext(cwd: string) {
	const notify = vi.fn();
	const setStatus = vi.fn();
	return { ctx: createContext(cwd, { mode: "tui", hasUI: true, ui: { notify, setStatus } }), notify, setStatus };
}

/**
 * Pi 0.99 changed bash to return a non-zero exit as an `isError` result; 0.84
 * throws. Detected from the installed bash, not from a version string.
 */
export async function bashReturnsNonZeroExit(): Promise<boolean> {
	const bash = createBashToolDefinition(tmpdir(), { operations: { exec: async () => ({ exitCode: 7 }) } });
	try {
		await bash.execute("probe", { command: "exit 7" }, undefined, undefined, createContext(tmpdir()));
		return true;
	} catch {
		return false;
	}
}

export function useTempDirs(): { createTempDir: () => Promise<string>; cleanup: () => Promise<void> } {
	const tempDirs: string[] = [];
	return {
		async createTempDir(): Promise<string> {
			const dir = await mkdtemp(join(tmpdir(), "pi-then-run-"));
			tempDirs.push(dir);
			return dir;
		},
		async cleanup(): Promise<void> {
			await Promise.all(tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })));
		},
	};
}
