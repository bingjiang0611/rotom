import { type TruncationResult, truncateHead, truncateTail } from "./truncate.ts";

const OMISSION = "[... output omitted ...]";
const LINE_OMISSION = "…";

function utf8Prefix(bytes: Buffer, start: number, end: number): string {
	while (end > start && (bytes[end] & 0xc0) === 0x80) end--;
	return bytes.toString("utf8", start, end);
}

interface RetainedText {
	head: string;
	headClipped: boolean;
	tail: string;
	tailBytes: number;
	tailStartsAtLineBoundary: boolean;
	clippedLinePrefix: string;
	bytes: number;
	newlines: number;
}

/** Keeps bounded UTF-8 excerpts. A checkpoint can restore the text before an overwritten progress frame. */
export class OutputExcerpt {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly headBytes: number;
	private state: RetainedText = {
		head: "",
		headClipped: false,
		tail: "",
		tailBytes: 0,
		tailStartsAtLineBoundary: true,
		clippedLinePrefix: "",
		bytes: 0,
		newlines: 0,
	};

	constructor(maxLines: number, maxBytes: number) {
		this.maxLines = maxLines;
		this.maxBytes = maxBytes;
		this.headBytes = Math.max(0, Math.floor((maxBytes - OMISSION.length - 2) / 3));
	}

	checkpoint(): RetainedText {
		return this.state;
	}

	restore(checkpoint: RetainedText): void {
		this.state = checkpoint;
	}

	get bytes(): number {
		return this.state.bytes;
	}

	get lines(): number {
		return this.state.newlines + (this.state.tail && !this.state.tail.endsWith("\n") ? 1 : 0);
	}

	get truncated(): boolean {
		return this.bytes > this.maxBytes || this.lines > this.maxLines;
	}

	append(text: string): void {
		if (!text) return;
		const addedBytes = Buffer.byteLength(text);
		const next = { ...this.state };
		next.bytes += addedBytes;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) next.newlines++;

		// Reserve the marker in both budgets. Each position is a UTF-8 boundary.
		if (!next.headClipped) {
			const available = this.headBytes - Buffer.byteLength(next.head);
			if (addedBytes <= available) {
				next.head += text;
			} else {
				const bytes = Buffer.from(text.slice(0, available + 2));
				next.head += utf8Prefix(bytes, 0, available);
				next.headClipped = true;
			}
		}

		next.tail += text;
		next.tailBytes += addedBytes;
		if (next.tailBytes > this.maxBytes * 4) {
			const bytes = Buffer.from(next.tail);
			let start = bytes.length - this.maxBytes * 2;
			while ((bytes[start] & 0xc0) === 0x80) start++;
			const lineStart = bytes.lastIndexOf(0x0a, start - 1) + 1;
			// Keep the start of just the line split by eviction, not its intervening bytes.
			if (lineStart === start) next.clippedLinePrefix = "";
			else if (lineStart > 0 || next.tailStartsAtLineBoundary) {
				const newline = bytes.indexOf(0x0a, start);
				const end = Math.min(lineStart + this.maxBytes, newline === -1 ? bytes.length : newline);
				next.clippedLinePrefix = utf8Prefix(bytes, lineStart, end);
			}
			next.tailStartsAtLineBoundary = lineStart === start;
			next.tail = bytes.toString("utf8", start);
			next.tailBytes = bytes.length - start;
		}
		this.state = next;
	}

	/** Drop a clipped leading line unless it is the only useful output. */
	retainedTail(): string {
		const { tail, tailStartsAtLineBoundary } = this.state;
		if (tailStartsAtLineBoundary) return tail;
		const rest = tail.slice(tail.indexOf("\n") + 1);
		return rest.trim() ? rest : tail;
	}

	snapshot(headAndTail = false): TruncationResult {
		const { maxBytes, maxLines, headBytes } = this;
		const tail = this.retainedTail();
		const totals = { totalLines: this.lines, totalBytes: this.bytes, maxBytes, maxLines };
		if (!headAndTail || !this.truncated || maxLines < 2 || maxBytes <= OMISSION.length + 1) {
			const result = truncateTail(tail, { maxBytes, maxLines });
			return {
				...result,
				...totals,
				truncated: this.truncated,
				truncatedBy: result.truncatedBy ?? (this.truncated ? (this.bytes > maxBytes ? "bytes" : "lines") : null),
			};
		}

		const { head, headClipped } = this.state;
		const headLines = Math.floor((maxLines - 1) / 3);
		// Prefer complete lines, but keep the start of an over-long first line.
		const lastNewline = head.lastIndexOf("\n");
		const first = truncateHead(headClipped && lastNewline >= 0 ? head.slice(0, lastNewline + 1) : head, {
			maxLines: headLines,
			maxBytes: headBytes,
		});
		const prefix = `${first.outputLines > 0 ? `${first.content.replace(/\n$/, "")}\n` : ""}${OMISSION}\n`;
		const tailLines = maxLines - first.outputLines - 1;
		const tailBytes = maxBytes - Buffer.byteLength(prefix);
		const last = truncateTail(tail, { maxLines: tailLines, maxBytes: tailBytes });
		const nominalTailBytes = maxBytes - headBytes - OMISSION.length - 2;
		const spare = tailBytes - last.outputBytes - 1 - Buffer.byteLength(LINE_OMISSION);
		if (
			spare > 0 &&
			last.outputLines > 0 &&
			last.outputLines < tailLines &&
			last.outputBytes <= nominalTailBytes &&
			!last.lastLinePartial
		) {
			// If a short suffix displaced an oversized line, keep that line's start too.
			// A long suffix already using the borrowed space takes priority on its own.
			const end = tail.length - Number(last.truncated && tail.endsWith("\n")) - last.content.length - 1;
			const line =
				end >= 0
					? tail.slice(tail.slice(0, end).lastIndexOf("\n") + 1, end)
					: tail !== this.state.tail
						? this.state.clippedLinePrefix
						: "";
			if (Buffer.byteLength(line) > nominalTailBytes) {
				const start = utf8Prefix(Buffer.from(line.slice(0, spare + 2)), 0, spare);
				if (start) {
					last.content = `${start}${LINE_OMISSION}\n${last.content}`;
					last.outputLines++;
					last.lastLinePartial = true;
				}
			}
		}
		const content = prefix + last.content;
		return {
			...last,
			...totals,
			content,
			truncated: true,
			truncatedBy: this.bytes > maxBytes ? "bytes" : "lines",
			outputBytes: Buffer.byteLength(content),
			outputLines: first.outputLines + last.outputLines,
		};
	}
}

/** Bare CR rewinds the current line; CRLF (even across chunks) ends it. Keep the last frame at EOF. */
export class ProgressExcerpt {
	private readonly excerpt: OutputExcerpt;
	private readonly keepCRLF: boolean;
	private lineStart: RetainedText;
	private pendingCR = false;
	folded = false;

	constructor(excerpt: OutputExcerpt, keepCRLF: boolean) {
		this.excerpt = excerpt;
		this.keepCRLF = keepCRLF;
		this.lineStart = excerpt.checkpoint();
	}

	append(text: string): void {
		let start = 0;
		let newline = text.indexOf("\n");
		while (start < text.length) {
			if (this.pendingCR) {
				this.pendingCR = false;
				if (text[start] === "\n") {
					if (this.keepCRLF) this.excerpt.append("\r");
				} else if (text[start] !== "\r" && this.lineStart.bytes !== this.excerpt.bytes) {
					this.excerpt.restore(this.lineStart);
					this.folded = true;
				} else if (text[start] === "\r" || this.keepCRLF) {
					this.folded = true;
				}
			}
			const cr = text.indexOf("\r", start);
			const end = cr === -1 ? text.length : cr;
			if (end > start) {
				let lastNewline = -1;
				while (newline !== -1 && newline < end) {
					lastNewline = newline;
					newline = text.indexOf("\n", newline + 1);
				}
				if (lastNewline !== -1) {
					this.excerpt.append(text.slice(start, lastNewline + 1));
					this.lineStart = this.excerpt.checkpoint();
					start = lastNewline + 1;
				}
				this.excerpt.append(text.slice(start, end));
			}
			if (cr === -1) break;
			this.pendingCR = true;
			start = cr + 1;
		}
	}

	finish(): void {
		if (this.pendingCR && this.keepCRLF) this.excerpt.append("\r");
		this.pendingCR = false;
	}
}
