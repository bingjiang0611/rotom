import { open } from "node:fs/promises";
import { splitIncompleteAnsiSuffix, stripAnsi } from "../../utils/ansi.ts";
import { createOutputFileStream, type OutputFileResult, type OutputFileStream } from "../../utils/output-files.ts";
import { sanitizeBinaryOutput } from "../../utils/shell.ts";
import { OutputExcerpt, ProgressExcerpt } from "./output-excerpt.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult } from "./truncate.ts";

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
	/** A separate display stream; the live snapshot and full log still receive raw output. */
	transform?: (text: string, final: boolean) => string;
	keepCRLF?: boolean;
}

/** Sanitize shell display text without leaking fragments of ANSI sequences split across chunks. */
export function createShellOutputSanitizer(): NonNullable<OutputAccumulatorOptions["transform"]> {
	let pendingAnsi = "";
	return (text, final) => {
		const { complete, pending } = splitIncompleteAnsiSuffix(pendingAnsi + text);
		pendingAnsi = final ? "" : pending;
		return sanitizeBinaryOutput(stripAnsi(complete));
	};
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	progressFolded?: boolean;
	/** The final tool excerpt lacks some original bytes, even if its cleaned text fits. */
	rawOutputOmitted?: boolean;
	/** Set once the full output goes to a file. While output streams in, `saved` means the file is being written. */
	fullOutputFile?: OutputFileResult;
}

export interface FullOutput {
	content: string;
	/** Whether `content` omits part of the output. */
	truncated: boolean;
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Appends decode chunks with a streaming UTF-8 decoder, keeps only a decoded
 * excerpt for display snapshots, and opens a temp file when the full output needs
 * to be preserved.
 */
export class OutputAccumulator {
	private readonly maxBytes: number;
	private readonly tempFilePrefix: string;
	private readonly transform: OutputAccumulatorOptions["transform"];
	private readonly decoder = new TextDecoder();
	private readonly rawExcerpt: OutputExcerpt;
	private readonly displayExcerpt: OutputExcerpt;
	private readonly progress: ProgressExcerpt;

	private rawChunks: Buffer[] = [];
	private totalRawBytes = 0;
	private finished = false;
	private rawOutputOmitted = false;

	private tempFile: OutputFileStream | undefined;

	constructor(options: OutputAccumulatorOptions = {}) {
		const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.tempFilePrefix = options.tempFilePrefix ?? "pi-output";
		this.transform = options.transform;
		this.rawExcerpt = new OutputExcerpt(maxLines, this.maxBytes);
		this.displayExcerpt = new OutputExcerpt(maxLines, this.maxBytes);
		this.progress = new ProgressExcerpt(this.displayExcerpt, options.keepCRLF ?? true);
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}

		this.totalRawBytes += data.length;
		this.appendDecodedText(this.decoder.decode(data, { stream: true }), false);

		if (data.length > 0) {
			// Operations may reuse their buffer after onData returns; the spool writes asynchronously.
			const owned = Buffer.from(data);
			if (this.tempFile || this.shouldUseTempFile()) this.ensureTempFile().write(owned);
			else this.rawChunks.push(owned);
		}
	}

	finish({ saveRaw = "progress" }: { saveRaw?: "progress" | "excerpt" | "limits" } = {}): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.appendDecodedText(this.decoder.decode(), true);
		// A bare CR at EOF is not printable; CRLF pairs have already been kept by the excerpt.
		if (saveRaw !== "excerpt") this.progress.finish();
		const overLimit = this.shouldUseTempFile() || this.displayExcerpt.truncated;
		// Compare bytes only when the original and display both fit in memory. Comparing decoded
		// strings (or individual chunks) would miss invalid UTF-8/BOM or mistake split ANSI for a change.
		this.rawOutputOmitted =
			saveRaw === "excerpt" &&
			(overLimit || !Buffer.from(this.displayExcerpt.retainedTail()).equals(Buffer.concat(this.rawChunks)));
		if (overLimit || this.rawOutputOmitted || (saveRaw === "progress" && this.progress.folded)) {
			this.ensureTempFile();
		}
	}

	snapshot(final = false): OutputSnapshot {
		// Consumers of live updates (including Background's foreign-bash adapter) expect a raw
		// prefix until a log exists, and a rolling tail thereafter. Only the final result is folded.
		const truncation = final ? this.displayExcerpt.snapshot(true) : this.rawExcerpt.snapshot();
		return {
			content: truncation.content,
			truncation,
			fullOutputFile: this.tempFile?.result,
			progressFolded: final && this.progress.folded,
			rawOutputOmitted: final && this.rawOutputOmitted,
		};
	}

	/** Flush and close the temp file. Never rejects: a failed file shows up as `failed` in later snapshots. */
	async closeTempFile(): Promise<void> {
		await this.tempFile?.close();
	}

	/**
	 * The complete output, for callers that can take more than the display snapshot. Call after
	 * `finish()` and `closeTempFile()`. Output longer than `maxBytes` raw bytes keeps its first and
	 * last `maxBytes / 2` bytes around an omission marker. When the temp file could not be saved, only
	 * the retained tail is left: up to its last `maxBytes` bytes, behind the same marker when output is
	 * missing.
	 */
	async readFullOutput(maxBytes: number): Promise<FullOutput> {
		const fullOutputFile = this.tempFile?.result;
		if (!fullOutputFile) {
			return { content: new TextDecoder().decode(Buffer.concat(this.rawChunks)), truncated: false };
		}
		if (fullOutputFile.kind === "failed") {
			return this.readRetainedOutput(maxBytes);
		}
		const file = await open(fullOutputFile.path, "r");
		try {
			const size = (await file.stat()).size;
			if (size <= maxBytes) {
				return { content: new TextDecoder().decode(await file.readFile()), truncated: false };
			}
			const headBytes = Math.floor(maxBytes / 2);
			const tailBytes = maxBytes - headBytes;
			const head = Buffer.alloc(headBytes);
			const tail = Buffer.alloc(tailBytes);
			await file.read(head, 0, headBytes, 0);
			await file.read(tail, 0, tailBytes, size - tailBytes);
			// Cut at character boundaries: streaming decode holds back an incomplete trailing sequence,
			// and the tail skips leading continuation bytes.
			const headText = new TextDecoder().decode(head, { stream: true });
			let tailStart = 0;
			while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++;
			const tailText = new TextDecoder().decode(tail.subarray(tailStart));
			const omitted = size - headBytes - tailBytes;
			return { content: `${headText}\n\n[... ${omitted} bytes omitted ...]\n\n${tailText}`, truncated: true };
		} finally {
			await file.close();
		}
	}

	private appendDecodedText(text: string, final: boolean): void {
		this.rawExcerpt.append(text);
		this.progress.append(this.transform ? this.transform(text, final) : text);
	}

	/** The retained tail within `maxBytes`, marked as truncated only when output is missing. */
	private readRetainedOutput(maxBytes: number): FullOutput {
		let bytes = Buffer.from(this.rawExcerpt.retainedTail(), "utf-8");
		if (bytes.length > maxBytes) {
			let start = bytes.length - maxBytes;
			while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
			bytes = bytes.subarray(start);
		}
		const tail = bytes.toString("utf-8");
		const omitted = this.rawExcerpt.bytes - bytes.length;
		if (omitted === 0) {
			return { content: tail, truncated: false };
		}
		return { content: `[... ${omitted} bytes omitted ...]\n\n${tail}`, truncated: true };
	}

	private shouldUseTempFile(): boolean {
		return this.totalRawBytes > this.maxBytes || this.rawExcerpt.truncated;
	}

	private ensureTempFile(): OutputFileStream {
		if (this.tempFile) {
			return this.tempFile;
		}
		const tempFile = createOutputFileStream(this.tempFilePrefix, ".log");
		this.tempFile = tempFile;
		for (const chunk of this.rawChunks) {
			tempFile.write(chunk);
		}
		this.rawChunks = [];
		return tempFile;
	}
}
