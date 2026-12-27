import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { splitBom } from "../../utils/text.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { isArgumentObject, normalizeStringAlias, prepareFilePath } from "./argument-aliases.ts";
import {
	accessErrorText,
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	type Edit,
	generateEditDiff,
	normalizeToLF,
} from "./edit-diff.ts";
import { formatEditResultPreview, MAX_EDIT_RESULT_LENGTH } from "./edit-result-preview.ts";
import { withFileMutationQueues } from "./file-mutation-queue.ts";
import { findFile, readCandidates } from "./path-utils.ts";
import { type EditRenderState, editRenderers } from "./renderers/edit.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: Type.String({ description: "Replacement text for this targeted edit." }),
	},
	{},
);

const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
		edits: Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{},
);

export const editToolSystemPromptContribution = {
	snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
	guidelines: [
		"Use edit for targeted changes. Batch changes to one file in a single call.",
		"Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
	],
} as const;

export type EditToolInput = Static<typeof editSchema>;

export interface EditToolDetails {
	/** Display-oriented diff of the changes made */
	diff: string;
	/** Standard unified patch of the changes made */
	patch: string;
	/** Line number of the first change in the new file (for editor navigation) */
	firstChangedLine?: number;
}

/**
 * Pluggable operations for the edit tool.
 * Override these to delegate file editing to remote systems (for example SSH).
 */
export interface EditOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Write content to a file */
	writeFile: (absolutePath: string, content: string) => Promise<void>;
	/**
	 * Check if file is readable and writable (throw if not). Reject with an error whose `code` is `ENOENT` for a path
	 * that names nothing: only then does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	access: (absolutePath: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

export interface EditToolOptions {
	/** Reports the actual target immediately before writing, including any fallback spelling. */
	onResolvedPath?: (absolutePath: string) => void;
	/** Custom operations for file editing. Default: local filesystem */
	operations?: EditOperations;
}

function prepareReplacement(input: unknown, index: number, requireExactStrings = false): unknown {
	if (!isArgumentObject(input)) return input;
	const edit = normalizeStringAlias(input, "oldText", "old_string", `edits.${index}.oldText`);
	const prepared = normalizeStringAlias(edit, "newText", "new_string", `edits.${index}.newText`);
	if (requireExactStrings || prepared !== input) {
		for (const key of ["oldText", "newText"]) {
			if (Object.hasOwn(prepared, key) && typeof prepared[key] !== "string") {
				throw new Error(`Invalid argument edits.${index}.${key}: expected a string.`);
			}
		}
	}
	return prepared;
}

function prepareReplacements(input: unknown): unknown {
	let edits = input;
	// Some models send a JSON string or a single object instead of an array.
	if (typeof input === "string") {
		try {
			const parsed: unknown = JSON.parse(input);
			if (Array.isArray(parsed) || isArgumentObject(parsed)) edits = parsed;
		} catch {
			return input; // Let schema validation report the malformed value.
		}
	}
	if (isArgumentObject(edits)) return [prepareReplacement(edits, 0, typeof input === "string")];
	if (!Array.isArray(edits)) return edits;
	const prepared = edits.map((edit, index) => prepareReplacement(edit, index));
	return prepared.every((edit, index) => edit === edits[index]) ? edits : prepared;
}

function prepareEditArguments(input: unknown): EditToolInput {
	if (!isArgumentObject(input)) return input as EditToolInput;
	const args = prepareFilePath<Record<string, unknown>>(input);
	const hasEdits = Object.hasOwn(args, "edits");
	const hasSnakeCase = Object.hasOwn(args, "old_string") || Object.hasOwn(args, "new_string");
	if (hasEdits && hasSnakeCase) {
		throw new Error(
			"Conflicting arguments: edits and top-level old_string/new_string. Put all replacements in edits.",
		);
	}
	const edits = prepareReplacements(args.edits);
	if (!hasSnakeCase && !Object.hasOwn(args, "oldText") && !Object.hasOwn(args, "newText")) {
		return (edits === args.edits ? args : { ...args, edits }) as EditToolInput;
	}

	// Keep the documented camelCase append contract, but never discard an explicitly invalid edits value.
	if (hasEdits && !Array.isArray(edits)) {
		throw new Error(
			"Invalid argument edits: supply an array of replacements, or omit edits to use a top-level pair.",
		);
	}
	const { oldText: _oldText, newText: _newText, old_string: _oldString, new_string: _newString, ...rest } = args;
	const index = Array.isArray(edits) ? edits.length : 0;
	const replacement: Record<string, unknown> = {};
	for (const key of ["oldText", "newText", "old_string", "new_string"]) {
		if (Object.hasOwn(args, key)) replacement[key] = args[key];
	}
	return {
		...rest,
		edits: [...(Array.isArray(edits) ? edits : []), prepareReplacement(replacement, index, true)],
	} as EditToolInput;
}

function validateEditInput(input: EditToolInput): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits };
}

export function createEditToolDefinition(
	cwd: string,
	options?: EditToolOptions,
): ToolDefinition<typeof editSchema, EditToolDetails | undefined, EditRenderState> {
	const ops = options?.operations ?? defaultEditOperations;
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
		promptSnippet: editToolSystemPromptContribution.snippet,
		promptGuidelines: [...editToolSystemPromptContribution.guidelines],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		renderShell: "self",
		prepareArguments: prepareEditArguments,
		async execute(_toolCallId, input: EditToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ExtensionContext) {
			const { path, edits } = validateEditInput(input);
			const candidates = readCandidates(path, ctx?.cwd || cwd);

			// Queued on every place the path may name, in request order: the lookup runs inside, so an edit and a
			// later write of one file never swap, and other files' mutations don't wait for it.
			return withFileMutationQueues(
				candidates.map((candidate) => candidate.absolutePath),
				async () => {
					// Do not reject from an abort event listener here: that would release the
					// mutation queue while an in-flight filesystem operation may still finish.
					// Checking signal.aborted after each await observes the same aborts while
					// keeping the queue locked until the current operation has settled.
					const throwIfAborted = (): void => {
						if (signal?.aborted) throw new Error("Operation aborted");
					};

					throwIfAborted();

					// Find the file and check it exists and is writable. Messages and the patch name the spelling found.
					const lookup = await findFile(
						candidates,
						(candidate) => ops.access(candidate),
						options?.operations ? "custom" : "local",
						signal,
					);
					throwIfAborted();
					const { spelling: shown, absolutePath } = lookup.candidate;
					if (lookup.kind === "failed")
						throw new Error(`Could not edit file: ${shown}. ${accessErrorText(lookup.error)}.`);

					// Read the file.
					const buffer = await ops.readFile(absolutePath);
					const rawContent = buffer.toString("utf-8");
					throwIfAborted();

					// Strip BOM before matching. The model will not include an invisible BOM in oldText.
					const { bom, text: content } = splitBom(rawContent);
					const normalizedContent = normalizeToLF(content);
					let prepared: ReturnType<typeof applyEditsToNormalizedContent>;
					try {
						prepared = applyEditsToNormalizedContent(normalizedContent, edits, shown);
					} catch (error) {
						// Matching is pure and precedes writeFile. Never attach this receipt to
						// write/abort errors: those may happen after the file was changed.
						throw new Error(
							`${error instanceof Error ? error.message : String(error)}\nNo edits were written by this call. Re-read the target before rebuilding the replacement.`,
							{ cause: error },
						);
					}
					const { baseContent, newContent, replacements } = prepared;
					// Prepare both diff views before writing, so computation cannot fail after the write.
					const editDiff = generateEditDiff(shown, baseContent, newContent, replacements);
					const summary = `Successfully replaced ${edits.length} block(s)`;
					const receipt = shown.length <= 512 ? `${summary} in ${shown}.` : `${summary}.`;
					// The model sees both text blocks with a newline between them.
					const preview = formatEditResultPreview(editDiff.diff, MAX_EDIT_RESULT_LENGTH - receipt.length - 1);
					throwIfAborted();

					// Splice into the original text, so untouched lines keep their line endings. Without any CR
					// the original is the normalized text, and the normalized result is already final.
					const finalContent =
						bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
					options?.onResolvedPath?.(absolutePath);
					await ops.writeFile(absolutePath, finalContent);
					throwIfAborted();

					return {
						content: [
							{
								type: "text",
								text: receipt,
							},
							{ type: "text", text: preview },
						],
						details: editDiff,
					};
				},
			);
		},
		...editRenderers,
	};
}

export function createEditTool(cwd: string, options?: EditToolOptions): TypeBoxAgentTool<typeof editSchema> {
	return wrapToolDefinition(createEditToolDefinition(cwd, options));
}
