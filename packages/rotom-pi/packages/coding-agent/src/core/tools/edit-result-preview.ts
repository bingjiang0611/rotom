export const EDIT_RESULT_PREVIEW_HEADER = "Applied diff (- old, + new line numbers):\n";

export const MAX_EDIT_RESULT_LENGTH = 3000;
const MAX_LINE_LENGTH = 240;
const OMITTED_LINES = "\n… (diff lines omitted) …\n";
const graphemes = new Intl.Segmenter();

function previewLine(diff: string, start: number, end: number): string {
	let line: string;
	if (end - start <= MAX_LINE_LENGTH) {
		line = diff.slice(start, end);
	} else {
		const limit = MAX_LINE_LENGTH - 1; // Leave room for the ellipsis.
		// Include the code point at the cut, even if it uses two UTF-16 units.
		const prefix = diff.slice(start, start + limit + 2);
		const cut = graphemes.segment(prefix).containing(limit)!.index;
		line = `${prefix.slice(0, cut)}…`;
	}
	// SoL-Pi's optional output reducer searches text blocks for these literal command receipts.
	return line.replace(/\[then_run:(succeeded|failed|skipped)\]/g, "[then_run\\:$1]");
}

function collectChangedLines(diff: string, budget: number, fromEnd = false): { text: string; omitted: boolean } {
	const lines: string[] = [];
	let edge = fromEnd ? diff.length : 0;
	let omitted = false;
	while (fromEnd ? edge > 0 : edge < diff.length) {
		const start = fromEnd ? diff.lastIndexOf("\n", edge - 1) + 1 : edge;
		const nextNewline = fromEnd ? edge : diff.indexOf("\n", start);
		const end = nextNewline === -1 ? diff.length : nextNewline;
		edge = fromEnd ? start - 1 : end + 1;
		if (diff[start] !== "+" && diff[start] !== "-") continue;
		const line = previewLine(diff, start, end);
		budget -= line.length + (lines.length > 0 ? 1 : 0);
		if (budget < 0) {
			omitted = true;
			break;
		}
		lines.push(line);
	}
	if (fromEnd) lines.reverse();
	return { text: lines.join("\n"), omitted };
}

/** Reuse the display diff, without another diff computation or an unbounded split/copy. */
export function formatEditResultPreview(diff: string, maxLength: number): string {
	const budget = maxLength - EDIT_RESULT_PREVIEW_HEADER.length;
	const all = collectChangedLines(diff, budget);
	if (!all.omitted) return EDIT_RESULT_PREVIEW_HEADER + all.text;

	const half = Math.floor((budget - OMITTED_LINES.length) / 2);
	const head = collectChangedLines(diff, half).text;
	const tail = collectChangedLines(diff, half, true).text;
	return EDIT_RESULT_PREVIEW_HEADER + head + OMITTED_LINES + tail;
}
