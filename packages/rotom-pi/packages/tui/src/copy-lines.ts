import { stripTerminalSequences, visibleWidth } from "./utils.ts";

/**
 * How one rendered row maps back to the unwrapped logical line it came from.
 * `continuation` is true when the row is a soft wrap of the previous row.
 */
export interface RenderedLineCopyInfo {
	readonly sourceLine: string;
	readonly sourceStart: number;
	readonly sourceEnd: number;
	readonly continuation: boolean;
	/** Visible columns in the rendered row occupied by this row's unwrapped content. */
	readonly contentStart: number;
	readonly contentEnd: number;
}

const renderedLineCopyInfo = new WeakMap<readonly string[], readonly (RenderedLineCopyInfo | undefined)[]>();

export function setRenderedLineCopyInfo(
	lines: readonly string[],
	infos: readonly (RenderedLineCopyInfo | undefined)[],
): void {
	if (lines.length !== infos.length) return;
	renderedLineCopyInfo.set(lines, infos);
}

export function getRenderedLineCopyInfo(
	lines: readonly string[],
): readonly (RenderedLineCopyInfo | undefined)[] | undefined {
	return renderedLineCopyInfo.get(lines);
}

export function copyRenderedLineCopyInfo(from: readonly string[], to: readonly string[]): void {
	const infos = renderedLineCopyInfo.get(from);
	if (infos && infos.length === to.length) renderedLineCopyInfo.set(to, infos);
}

/** Copy metadata onto rows produced by adding equal left/top padding around `from`. */
export function padRenderedLineCopyInfo(
	from: readonly string[],
	to: readonly string[],
	options: { left?: number; top?: number } = {},
): void {
	const infos = renderedLineCopyInfo.get(from);
	if (!infos) return;
	const left = options.left ?? 0;
	const top = options.top ?? 0;
	const result = new Array<RenderedLineCopyInfo | undefined>(to.length).fill(undefined);
	for (let index = 0; index < infos.length; index++) {
		const info = infos[index];
		if (!info) continue;
		result[top + index] = {
			...info,
			contentStart: info.contentStart + left,
			contentEnd: info.contentEnd + left,
		};
	}
	if (result.length === to.length) renderedLineCopyInfo.set(to, result);
}

/** Join metadata for a container's leaf line arrays onto its combined output lines. */
export function joinRenderedLineCopyInfo(
	leafLines: readonly (readonly string[])[],
	joinedLines: readonly string[],
): void {
	const result: Array<RenderedLineCopyInfo | undefined> = [];
	let hasInfo = false;
	for (const lines of leafLines) {
		const infos = renderedLineCopyInfo.get(lines);
		if (infos) hasInfo = true;
		for (let index = 0; index < lines.length; index++) result.push(infos?.[index]);
	}
	if (hasInfo && result.length === joinedLines.length) renderedLineCopyInfo.set(joinedLines, result);
}

/** Map wrapped output fragments back to their source line and visible column range. */
export function mapWrappedLinesToSource(
	source: string,
	wrappedLines: readonly string[],
	contentStart: number,
): Array<RenderedLineCopyInfo | undefined> {
	const sourceLines = stripTerminalSequences(source).split(/\r\n|\r|\n/);
	let lineIndex = 0;
	let cursor = 0;
	let firstOnLine = true;

	return wrappedLines.map((wrappedLine) => {
		const plain = stripTerminalSequences(wrappedLine);
		let foundIndex = -1;

		if (plain.length === 0) {
			const currentLine = sourceLines[lineIndex] ?? "";
			if (currentLine.length > 0 && cursor >= currentLine.length && lineIndex < sourceLines.length - 1) {
				lineIndex++;
				cursor = 0;
				firstOnLine = true;
			}
			const line = sourceLines[lineIndex] ?? "";
			foundIndex = Math.min(cursor, line.length);
		} else {
			while (lineIndex < sourceLines.length) {
				const candidate = sourceLines[lineIndex]!.indexOf(plain, cursor);
				if (candidate !== -1) {
					foundIndex = candidate;
					break;
				}
				lineIndex++;
				cursor = 0;
				firstOnLine = true;
			}
			if (foundIndex === -1) return undefined;
		}

		const sourceLine = sourceLines[lineIndex];
		if (sourceLine === undefined) return undefined;
		const sourceEnd = foundIndex + plain.length;
		const info: RenderedLineCopyInfo = {
			sourceLine,
			sourceStart: foundIndex,
			sourceEnd,
			continuation: !firstOnLine,
			contentStart,
			contentEnd: contentStart + visibleWidth(wrappedLine),
		};
		cursor = sourceEnd;
		firstOnLine = false;
		if (plain.length === 0 && sourceLine.length === 0) {
			lineIndex++;
			cursor = 0;
			firstOnLine = true;
		}
		return info;
	});
}
