import type { ImageContent, ModelImageResizeOptions, TextContent } from "@earendil-works/pi-ai";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { processImage } from "../../utils/image-process.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { isArgumentObject, normalizeStringAlias } from "./argument-aliases.ts";
import { findFile, readCandidates } from "./path-utils.ts";
import { readRenderers } from "./renderers/read.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";
import {
	isStreamableRange,
	readLocalFileChunks,
	selectLinesFromBuffer,
	selectLinesFromStream,
} from "./read-streaming.ts";

const MAX_BATCH_FILES = 8;
const BATCH_MAX_LINES = DEFAULT_MAX_LINES;
const BATCH_MAX_BYTES = DEFAULT_MAX_BYTES;

const readRangeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

const readSchema = Type.Object({
	path: Type.Optional(
		Type.String({ description: "Path to the file to read (relative or absolute). Provide path or files." }),
	),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
	files: Type.Optional(
		Type.Array(readRangeSchema, {
			minItems: 1,
			description:
				"Batch read 1-8 file slices in one call. Each entry has path and optional offset/limit; the combined output stays within one read budget and every slice has its own header.",
		}),
	),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: ["Use read to examine files instead of cat or sed."],
} as const;

export type ReadToolInput = Static<typeof readSchema>;

/**
 * Result for programmatic callers such as codemode scripts: the text for text files, and an image
 * block for images that codemode's `image()` accepts. `note` is the text that goes with the image,
 * such as resize hints. Property descriptions are left out so the type stays on one line in tool
 * descriptions.
 */
const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);

export type ReadToolOutput = Static<typeof readOutputSchema>;

export interface ReadToolDetails {
	truncation?: TruncationResult;
	/**
	 * Id of the model that was selected when the image was read, if it has no image input. Shown to the user only:
	 * the model gets pi-ai's placeholder per request, so the stored result stays right after a model switch.
	 */
	imageUnsupportedByModel?: string;
}

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/**
	 * Check if file is readable (throw if not). Reject with an error whose `code` is `ENOENT` for a path that names
	 * nothing: only then does the tool try the path's other spellings (Unicode spaces, macOS screenshot names).
	 */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/**
	 * Stream file contents in chunks. When present, text files are read through it and only the lines
	 * that will be shown are kept in memory; otherwise readFile loads the whole file. Stop reading when
	 * the signal aborts; the read tool also stops consuming the stream then.
	 */
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	createReadStream: readLocalFileChunks,
	access: (path) => fsAccess(path, constants.R_OK),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
};

export interface ReadToolOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
}


function toReadOutput(content: (TextContent | ImageContent)[]): ReadToolOutput {
	const text = content.find((block) => block.type === "text")?.text ?? "";
	const image = content.find((block) => block.type === "image");
	return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: text } : text;
}

function prepareReadArguments(input: unknown): unknown {
	if (!isArgumentObject(input)) return input;
	let prepared = normalizeStringAlias(input, "path", "file_path");
	if (Array.isArray(prepared.files)) {
		prepared = {
			...prepared,
			files: prepared.files.map((item) =>
				isArgumentObject(item) ? normalizeStringAlias(item, "path", "file_path") : item,
			),
		};
	}
	return prepared;
}

function countOutputLines(text: string): number {
	return text.length === 0 ? 0 : text.split("\n").length;
}

function batchHeader(entry: { path: string; offset?: number; limit?: number }): string {
	const range =
		entry.offset === undefined && entry.limit === undefined
			? ""
			: ` (offset=${entry.offset ?? 1}${entry.limit !== undefined ? `, limit=${entry.limit}` : ""})`;
	return `## ${entry.path}${range}`;
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const fallbackResizeOptions = options?.resizeOptions;
	const ops = options?.operations ?? defaultReadOperations;

	const readOne = (
		path: string,
		offset: number | undefined,
		limit: number | undefined,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext | undefined,
	) =>
		new Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }>(
			(resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let aborted = false;
				const onAbort = () => {
					aborted = true;
					reject(new Error("Operation aborted"));
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const lookup = await findFile(
							readCandidates(path, ctx?.cwd || cwd),
							(candidate) => ops.access(candidate),
							options?.operations ? "custom" : "local",
							signal,
						);
						if (aborted) return;
						if (lookup.kind === "failed") throw lookup.error;
						const { absolutePath, spelling: shown } = lookup.candidate;
						const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
						let content: (TextContent | ImageContent)[];
						let details: ReadToolDetails | undefined;
						if (mimeType) {
							// Read image as binary.
							const buffer = await ops.readFile(absolutePath);
							const processed = await processImage(buffer, mimeType, {
								autoResizeImages,
								resizeOptions: ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions,
							});
							if (!processed.ok) {
								const textNote = `Read image file ${shown} [${mimeType}]\n${processed.message}`;
								content = [{ type: "text", text: textNote }];
							} else {
								let textNote = `Read image file ${shown} [${processed.mimeType}]`;
								if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
								content = [
									{ type: "text", text: textNote },
									{ type: "image", data: processed.data, mimeType: processed.mimeType },
								];
								if (ctx?.model && !ctx.model.input.includes("image")) {
									details = { imageUnsupportedByModel: ctx.model.id };
								}
							}
						} else {
							// Read text content. Convert offset from 1-indexed input to 0-indexed line access.
							const startLine = offset ? Math.max(0, offset - 1) : 0;
							const startLineDisplay = startLine + 1;
							const { totalFileLines, truncation, firstLineBytes } =
								ops.createReadStream && isStreamableRange(offset, limit)
									? await selectLinesFromStream(
											ops.createReadStream(absolutePath, { signal }),
											startLine,
											limit,
											signal,
										)
									: selectLinesFromBuffer(await ops.readFile(absolutePath), startLine, limit);
							if (aborted) return;
							// Check if offset is out of bounds.
							if (startLine >= totalFileLines) {
								throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
							}
							// A user-specified limit is honored before truncation.
							const userLimitedLines =
								limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines) - startLine;
							let outputText: string;
							if (truncation.firstLineExceedsLimit) {
								// First line alone exceeds the byte limit. Point the model at a bash fallback.
								const firstLineSize = formatSize(firstLineBytes);
								outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${shown} | head -c ${DEFAULT_MAX_BYTES}]`;
								details = { truncation };
							} else if (truncation.truncated) {
								// Truncation occurred. Build an actionable continuation notice.
								const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
								const nextOffset = endLineDisplay + 1;
								outputText = truncation.content;
								if (truncation.truncatedBy === "lines") {
									outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
								} else {
									outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
								}
								details = { truncation };
							} else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
								// User-specified limit stopped early, but the file still has more content.
								const remaining = totalFileLines - (startLine + userLimitedLines);
								const nextOffset = startLine + userLimitedLines + 1;
								outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
							} else {
								// No truncation and no remaining user-limited content.
								outputText = truncation.content;
							}
							content = [{ type: "text", text: outputText }];
						}

						if (aborted) return;
						signal?.removeEventListener("abort", onAbort);
						resolve({ content, details });
					} catch (error: any) {
						signal?.removeEventListener("abort", onAbort);
						if (!aborted) reject(error);
					}
				})();
			},
		);

	const readBatch = async (
		files: ReadToolInput["files"] & {},
		signal: AbortSignal | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }> => {
		if (!Array.isArray(files) || files.length < 1 || files.length > MAX_BATCH_FILES) {
			throw new Error(`Provide 1-${MAX_BATCH_FILES} entries in files.`);
		}
		let combined = "";
		const images: ImageContent[] = [];
		let imageUnsupportedByModel: string | undefined;
		const fits = (text: string) =>
			Buffer.byteLength(text, "utf8") <= BATCH_MAX_BYTES && countOutputLines(text) <= BATCH_MAX_LINES;
		const appendIfFits = (notice: string) => {
			const candidate = `${combined}${combined ? "\n\n" : ""}${notice}`;
			if (fits(candidate)) combined = candidate;
		};
		for (let index = 0; index < files.length; index++) {
			const entry = files[index]!;
			if (typeof entry?.path !== "string" || entry.path.length === 0) {
				throw new Error(`files[${index}].path must be a non-empty string`);
			}
			if (entry.limit !== undefined && (!Number.isInteger(entry.limit) || entry.limit <= 0)) {
				throw new Error(`files[${index}].limit must be a positive integer`);
			}
			if (signal?.aborted) throw new Error("Operation aborted");
			const separator = combined ? "\n\n" : "";
			const prefix = `${combined}${separator}`;
			const usedLines = countOutputLines(prefix) + 2;
			const usedBytes = Buffer.byteLength(prefix, "utf8");
			const linesLeft = BATCH_MAX_LINES - usedLines - 2; // header + blank line
			const bytesLeft = BATCH_MAX_BYTES - usedBytes;
			if (linesLeft < 1 || bytesLeft < 1) {
				appendIfFits(
					`[Batch output budget reached; ${files.length - index} file(s) omitted. Request them separately or with a smaller offset/limit.]`,
				);
				break;
			}
			const effectiveLimit = entry.limit === undefined ? linesLeft : Math.min(entry.limit, linesLeft);
			const header = batchHeader(entry);
			let section: string;
			let sectionImages: ImageContent[] = [];
			let sectionImageUnsupported: string | undefined;
			try {
				const result = await readOne(entry.path, entry.offset, effectiveLimit, signal, ctx);
				const fileText = result.content
					.filter((block): block is TextContent => block.type === "text")
					.map((block) => block.text)
					.join("\n");
				section = `${header}\n${fileText}`;
				sectionImages = result.content.filter((block): block is ImageContent => block.type === "image");
				sectionImageUnsupported = result.details?.imageUnsupportedByModel;
			} catch (error) {
				if (signal?.aborted || (error instanceof Error && error.message === "Operation aborted")) throw error;
				const reason = error instanceof Error ? error.message : String(error);
				section = `${header}\n[Error reading file: ${reason}]`;
			}
			if (images.length + sectionImages.length > 1) {
				throw new Error("Batch read supports at most one image; read images one at a time.");
			}
			const candidate = `${prefix}${section}`;
			if (fits(candidate)) {
				combined = candidate;
				images.push(...sectionImages);
				imageUnsupportedByModel ??= sectionImageUnsupported;
				continue;
			}
			const suffix = `\n\n[Batch output budget reached; ${files.length - index} file(s) omitted or truncated. Request a smaller subset or use offset/limit.]`;
			let roomBytes =
				BATCH_MAX_BYTES - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
			let roomLines =
				BATCH_MAX_LINES - countOutputLines(prefix) - countOutputLines(suffix) + 1;
			let settled = false;
			for (let attempt = 0; attempt < 4 && roomBytes > 0 && roomLines > 0; attempt++) {
				const clipped = truncateHead(section, { maxLines: roomLines, maxBytes: roomBytes });
				const clippedCandidate = `${prefix}${clipped.content}${suffix}`;
				if (fits(clippedCandidate)) {
					combined = clippedCandidate;
					if (!clipped.truncated) {
						images.push(...sectionImages);
						imageUnsupportedByModel ??= sectionImageUnsupported;
					}
					settled = true;
					break;
				}
				const excessBytes = Buffer.byteLength(clippedCandidate, "utf8") - BATCH_MAX_BYTES;
				const excessLines = countOutputLines(clippedCandidate) - BATCH_MAX_LINES;
				if (excessBytes <= 0 && excessLines <= 0) break;
				if (excessBytes > 0) roomBytes -= excessBytes;
				if (excessLines > 0) roomLines -= excessLines;
			}
			if (!settled) {
				appendIfFits(
					`[Batch output budget reached; ${files.length - index} file(s) omitted. Request them separately or with a smaller offset/limit.]`,
				);
			}
			break;
		}
		return {
			content: [{ type: "text", text: combined }, ...images],
			details: imageUnsupportedByModel ? { imageUnsupportedByModel } : undefined,
		};
	};

	return {
		name: "read",
		label: "read",
		description: `Read the contents of a file, or a batch of file slices in one call via files. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete. Batch files share one output budget and get a "## path" header per slice.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		outputSchema: readOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		prepareArguments: prepareReadArguments as (input: unknown) => ReadToolInput,
		async execute(
			_toolCallId,
			args: ReadToolInput,
			signal?: AbortSignal,
			_onUpdate?,
			ctx?: ExtensionContext,
		) {
			const { path, offset, limit, files } = args;
			if (files !== undefined) {
				if (path !== undefined || offset !== undefined || limit !== undefined) {
					throw new Error("Use either path or files, not both.");
				}
				return readBatch(files, signal, ctx).then((result) => ({
					...result,
					structuredContent: toReadOutput(result.content),
				}));
			}
			if (typeof path !== "string" || path.length === 0) {
				throw new Error('Missing path: provide "path" or "files".');
			}
			return readOne(path, offset, limit, signal, ctx).then((result) => ({
				...result,
				structuredContent: toReadOutput(result.content),
			}));
		},
		...readRenderers,
	};
}
export function createReadTool(cwd: string, options?: ReadToolOptions): TypeBoxAgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
