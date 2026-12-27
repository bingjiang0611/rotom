/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * Action Fusion - fuse a file mutation and its follow-up command into one turn.
 *
 * Base pi rollouts repeatedly showed the same pair of turns: edit or write a
 * file, then run a command to test, build, or start it. This extension replaces
 * the built-in `edit` and `write` tools with versions that take an optional
 * `then_run` object, apply the mutation, run the command, and return one
 * combined observation. The model decision between the two turns disappears.
 *
 * Everything else about `edit` and `write` is inherited from the built-in
 * definitions: their schemas, prompt text, argument shims, and renderers.
 *
 * This standalone version composes only Pi's public tool definitions.
 */

import {
	type BashToolOptions,
	createEditToolDefinition,
	createWriteToolDefinition,
	type EditToolDetails,
	type EditToolOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type WriteToolOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { editPaths, resolveToolPath } from "./file-queue.ts";
import { isNestedToolCallId, renderSolPiTool, showSolPiSavings } from "../../tui.ts";
import { createThenRunSchema, normalizeThenRun, runFusedMutation, type ThenRunInput, type ThenRunStatus } from "./then-run.ts";

const EDIT_THEN_RUN_DESCRIPTION =
	"Synchronous foreground command to run next on this file after the edit succeeds — e.g. quick build, test, or check; optional hard timeout in seconds (no default timeout; does not auto-background—use bash or job_start for long-running commands or servers). Skipped if the edit fails; a non-zero exit or timeout is reported as failed but keeps the edit.";
const WRITE_THEN_RUN_DESCRIPTION =
	"Synchronous foreground command to run next on this file after the write succeeds — e.g. quick build, test, or check; optional hard timeout in seconds (no default timeout; does not auto-background—use bash or job_start for long-running commands or servers). Skipped if the write fails; a non-zero exit or timeout is reported as failed but keeps the write.";

export interface ActionFusionOptions {
	/** Optional programmatic bash overrides, primarily for tests and embedded runtimes. */
	readonly bashOptions?: BashToolOptions;
	/** Overrides for the underlying built-in `edit` tool. */
	readonly editOptions?: EditToolOptions;
	/** Overrides for the underlying built-in `write` tool. */
	readonly writeOptions?: WriteToolOptions;
}

/**
 * Built-in tool definitions capture their cwd in closures, so keep one per
 * working directory instead of rebuilding them on every call and every redraw.
 */
function memoizeByCwd<T>(create: (cwd: string) => T): (cwd: string) => T {
	const cache = new Map<string, T>();
	return (cwd) => {
		const cached = cache.get(cwd);
		if (cached) return cached;
		const created = create(cwd);
		cache.set(cwd, created);
		return created;
	};
}

/**
 * Keep the advertised schema a strict single object, while accepting models that
 * still emit the shorthand plain string. Normalization runs before schema validation.
 */
function normalizeThenRunArguments<T>(prepare: ((input: unknown) => T) | undefined): (input: unknown) => T {
	return (input: unknown) => {
		const prepared = (prepare ? prepare(input) : input) as T;
		if (prepared !== null && typeof prepared === "object" && !Array.isArray(prepared)) {
			const record = prepared as Record<string, unknown>;
			if (typeof record.then_run === "string") {
				return { ...record, then_run: { command: record.then_run } } as T;
			}
		}
		return prepared;
	};
}

/**
 * Announce the avoided round-trip only when the command actually succeeded,
 * as reported by the fusion itself, never by matching command output. Calls
 * from a codemode script (`<parent id>/<n>`) save no model round-trip of their
 * own: the script already chains tools inside one model call.
 */
function announceSavings(status: ThenRunStatus, toolCallId: string, ctx: ExtensionContext): void {
	if (status !== "succeeded" || isNestedToolCallId(toolCallId)) return;
	showSolPiSavings(ctx, "Action Fusion", "1 model round-trip avoided");
}

/**
 * Show the savings banner on a fused call unless it settled as an error: a
 * failed or skipped command avoided no round-trip. Pi redraws the call row
 * with the settled `isError` as well, so both renderers drop it together.
 */
function showsSavingsBanner(thenRun: unknown, context: { readonly isError?: boolean }): boolean {
	return Boolean(thenRun) && !context.isError;
}

export function createActionFusionExtension(options: ActionFusionOptions = {}): ExtensionFactory {
	const baseEdit = memoizeByCwd((cwd: string) => createEditToolDefinition(cwd, options.editOptions));
	const baseWrite = memoizeByCwd((cwd: string) => createWriteToolDefinition(cwd, options.writeOptions));

	return (pi: ExtensionAPI) => {
		const editTemplate = baseEdit(process.cwd());
		const writeTemplate = baseWrite(process.cwd());

		const editParameters = Type.Object({
			...editTemplate.parameters.properties,
			then_run: createThenRunSchema(EDIT_THEN_RUN_DESCRIPTION),
		});
		const writeParameters = Type.Object({
			...writeTemplate.parameters.properties,
			then_run: createThenRunSchema(WRITE_THEN_RUN_DESCRIPTION),
		});

		pi.registerTool<typeof editParameters, EditToolDetails | undefined>({
			...editTemplate,
			parameters: editParameters,
			prepareArguments: normalizeThenRunArguments(editTemplate.prepareArguments),
			async execute(toolCallId, input, signal, onUpdate, ctx) {
				const { then_run, ...editInput } = input as typeof input & { then_run?: ThenRunInput | string };
				const thenRun = then_run === undefined ? undefined : normalizeThenRun(then_run);
				if (then_run !== undefined && thenRun === undefined) throw new Error("Invalid then_run: expected a command string or { command, timeout? }.");
				const candidates = editPaths(ctx.cwd, input.path);
				const { result, status } = await runFusedMutation({
					toolCallId,
					absolutePath: candidates,
					thenRun,
					bashOptions: options.bashOptions,
					signal,
					ctx,
					mutate: (onResolvedPath) => {
						// Bind the callback to this call, never a cached definition shared by concurrent edits.
						const editOptions = { ...options.editOptions, onResolvedPath };
						const edit = candidates.length > 1 && thenRun
							? createEditToolDefinition(ctx.cwd, editOptions)
							: baseEdit(ctx.cwd);
						return edit.execute(toolCallId, editInput, signal, onUpdate, ctx);
					},
				});
				announceSavings(status, toolCallId, ctx);
				return result;
			},
			renderCall: (args, theme, context) => {
				const base = baseEdit(context.cwd).renderCall!(args, theme, context);
				return showsSavingsBanner(args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
			renderResult: (result, resultOptions, theme, context) => {
				const base = baseEdit(context.cwd).renderResult!(result, resultOptions, theme, context);
				return showsSavingsBanner(context.args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
		});

		pi.registerTool<typeof writeParameters, undefined>({
			...writeTemplate,
			parameters: writeParameters,
			prepareArguments: normalizeThenRunArguments(writeTemplate.prepareArguments),
			async execute(toolCallId, input, signal, onUpdate, ctx) {
				const { then_run, ...writeInput } = input as typeof input & { then_run?: ThenRunInput | string };
				const thenRun = then_run === undefined ? undefined : normalizeThenRun(then_run);
				if (then_run !== undefined && thenRun === undefined) throw new Error("Invalid then_run: expected a command string or { command, timeout? }.");
				const { result, status } = await runFusedMutation({
					toolCallId,
					absolutePath: resolveToolPath(ctx.cwd, input.path),
					thenRun,
					bashOptions: options.bashOptions,
					signal,
					ctx,
					mutate: () => baseWrite(ctx.cwd).execute(toolCallId, writeInput, signal, onUpdate, ctx),
				});
				announceSavings(status, toolCallId, ctx);
				return result;
			},
			renderCall: (args, theme, context) => {
				const base = baseWrite(context.cwd).renderCall!(args, theme, context);
				return showsSavingsBanner(args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
			renderResult: (result, resultOptions, theme, context) => {
				const base = baseWrite(context.cwd).renderResult!(result, resultOptions, theme, context);
				return showsSavingsBanner(context.args.then_run, context)
					? renderSolPiTool(theme, "Action Fusion", "1 model round-trip avoided", base)
					: base;
			},
		});
	};
}

export type { ThenRunInput } from "./then-run.ts";
export { normalizeThenRun } from "./then-run.ts";
export {
	assertUnchangedBeforeCommand,
	executeMutationThenRun,
	THEN_RUN_FAILED,
	THEN_RUN_SKIPPED,
	THEN_RUN_SUCCEEDED,
} from "./then-run.ts";

export function registerActionFusion(pi: ExtensionAPI): void {
	createActionFusionExtension()(pi);
}

export default registerActionFusion;
