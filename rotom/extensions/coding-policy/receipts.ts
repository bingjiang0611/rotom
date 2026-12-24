/**
 * Per-turn evidence receipt.
 *
 * The accumulator is a pure fold over this turn's tool results: commands run,
 * command failures, results whose output the model could not read, and whether a
 * check ran after the last file change. `receiptLine` renders that state as the
 * single line `index.ts` appends at the very end of the outgoing context. The
 * line never enters session history, so it cannot accumulate, and everything
 * before it stays byte-identical between requests.
 *
 * "Unreadable" is deliberately narrow: output was truncated without a saved full
 * log, or the tool failed before producing a result. A grep that exits 1, or a
 * command that exits 0 with empty output, answered the question completely, so
 * neither counts.
 */

export const RECEIPT_MESSAGE_TYPE = "evidence-receipt";

/** The subset of `tool_result` fields the accumulator reads. */
export type ToolResultFacts = {
	toolName: string;
	isError: boolean;
	details?: unknown;
	input?: unknown;
	content?: unknown;
	structuredContent?: unknown;
};

export type TurnReceipt = {
	results: number;
	commands: number;
	failed: number;
	unreadable: number;
	changes: number;
	checkAfterLastChange: boolean;
};

const MUTATION_TOOLS = new Set(["edit", "write", "multi_edit", "apply_patch"]);
/**
 * bash throws these before any command result exists; every other bash outcome,
 * including a non-zero exit, carries output the model can read.
 */
const BASH_NO_RESULT = new Set(["command_timeout", "cwd_missing", "no_exit_code"]);

type Details = {
	code?: unknown;
	truncation?: { truncated?: unknown };
	fullOutputPath?: unknown;
	full_output_path?: unknown;
	fullOutputError?: unknown;
	full_output_error?: unknown;
	actionFusion?: { version?: unknown; mutation?: unknown; followup?: unknown };
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const block = recordOf(part);
			return block?.type === "text" && typeof block.text === "string" ? block.text : "";
		})
		.join("\n");
}

/**
 * A truncated excerpt is still readable when the tool saved the full output to a log
 * file and named it in details or in the rendered `Full output: <path>` notice. A
 * failed save (`fullOutputError`, `Could not save the full output`) is not readable.
 */
function hasSavedFullOutput(details: Details, structuredContent: unknown, content: unknown): boolean {
	const structured = recordOf(structuredContent);
	if (nonEmptyString(details.fullOutputError) || nonEmptyString(details.full_output_error)
		|| nonEmptyString(structured?.full_output_error) || nonEmptyString(structured?.fullOutputError)) return false;
	if (nonEmptyString(details.fullOutputPath) || nonEmptyString(details.full_output_path)
		|| nonEmptyString(structured?.full_output_path) || nonEmptyString(structured?.fullOutputPath)) return true;
	const text = resultText(content);
	for (const match of text.matchAll(/(?:^|[\s\[(])Full output:\s*([^\r\n\]]+)/gu)) {
		const candidate = match[1]!.replace(/\s+\(read (?:it )?with offset\/limit\)\s*$/u, "").trim();
		if (!candidate || /^(?:undefined|Could not save\b)/iu.test(candidate)) continue;
		return true;
	}
	return false;
}

const PATCH_READ_ONLY_FLAGS = new Set(["--check", "--stat", "--numstat", "--summary", "--dry-run", "--abort"]);

/** Split shell text on top-level separators, keeping quotes and heredoc bodies opaque. */
function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let escaped = false;
	let heredocDelimiter: string | undefined;
	const flush = () => {
		const trimmed = current.trim();
		if (trimmed) segments.push(trimmed);
		current = "";
	};
	for (const line of command.split("\n")) {
		if (heredocDelimiter !== undefined) {
			if (line.trim() === heredocDelimiter) heredocDelimiter = undefined;
			continue;
		}
		for (let index = 0; index < line.length; index++) {
			const char = line[index]!;
			if (escaped) {
				current += char;
				escaped = false;
				continue;
			}
			if (quote === "'") {
				current += char;
				if (char === "'") quote = undefined;
				continue;
			}
			if (quote === '"') {
				current += char;
				if (char === "\\") escaped = true;
				else if (char === '"') quote = undefined;
				continue;
			}
			if (char === "\\") {
				current += char;
				escaped = true;
				continue;
			}
			if (char === "'" || char === '"') {
				quote = char;
				current += char;
				continue;
			}
			if (char === "<" && line[index + 1] === "<" && line[index + 2] !== "<") {
				const match = line.slice(index).match(/^<<-?\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|]+))/u);
				if (match) {
					current += match[0];
					heredocDelimiter = match[1] ?? match[2] ?? match[3];
					index += match[0].length - 1;
					continue;
				}
			}
			if (char === ";") {
				flush();
				continue;
			}
			if (char === "|" || (char === "&" && line[index + 1] === "&")) {
				if ((char === "|" && line[index + 1] === "|") || (char === "&" && line[index + 1] === "&")) index++;
				flush();
				continue;
			}
			current += char;
		}
		if (quote === undefined) flush();
		else current += "\n";
	}
	flush();
	return segments;
}

/** Shell commands that clearly mutate files; undetected bash stays explicitly uninspected. */
function bashCommandMutates(input: unknown): boolean {
	const command = recordOf(input)?.command;
	if (typeof command !== "string" || !command.trim()) return false;
	for (const raw of splitShellSegments(command)) {
		let segment = raw.trim();
		if (!segment) continue;
		segment = segment.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/u, "");
		segment = segment.replace(/^(?:(?:sudo|command|exec|builtin)\s+)+/u, "");
		const tokens = segment.split(/\s+/u).filter(Boolean);
		const first = tokens[0]?.replace(/^.*\//u, "");
		if (!first) continue;
		if (first === "apply_patch") return true;
		if (first === "patch") {
			if (tokens.slice(1).some((token) => token === "--dry-run")) continue;
			if (tokens.slice(1).some((token) => /^-p\d*$/u.test(token) || /^--(?:strip|input|directory|unified|forward)\b/u.test(token))) return true;
			continue;
		}
		if (first === "sed" && tokens.slice(1).some((token) => /^-[A-Za-z]*i[A-Za-z]*$/u.test(token))) return true;
		if (first === "perl" && tokens.slice(1).some((token) => /^-[A-Za-z]*i[A-Za-z]*$/u.test(token))) return true;
		if (first === "git") {
			for (let index = 1; index < tokens.length; index++) {
				const token = tokens[index]!;
				if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(token)) { index++; continue; }
				if (token.startsWith("-")) continue;
				if (["apply", "am", "cherry-pick", "revert", "merge", "rebase"].includes(token)) {
					if (tokens.slice(index + 1).some((rest) => PATCH_READ_ONLY_FLAGS.has(rest.split(/=/u)[0]!))) continue;
					return true;
				}
				break;
			}
		}
	}
	return false;
}

const BASH_MUTATION_SUCCESS = /Success\. Updated the following files:|Done!/u;
const READ_RESULT_TOOLS = new Set(["read", "grep", "find", "ls"]);
const CHECK_RUNNERS = new Set([
	"vitest", "jest", "mocha", "ava", "tap", "pytest", "phpunit", "rspec",
	"tsc", "eslint", "biome", "prettier", "ruff", "mypy", "flake8", "pyright", "stylelint", "golangci-lint",
]);
const CHECK_GIT_SUBCOMMANDS = new Set(["diff", "status", "log", "show", "grep", "describe", "rev-parse", "ls-files", "diff-index"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const CHECK_SCRIPT_NAME = /^(?:test|tests|lint|typecheck|type-?check|check|build|verify|validate)(?:[:_-].*)?$/iu;

/** True when a bash command is plausibly verification (git inspection, tests, lint/build). */
function bashCommandChecks(input: unknown): boolean {
	const command = recordOf(input)?.command;
	if (!nonEmptyString(command)) return true;
	for (const raw of command.split(/&&|\|\||[;\n]/u)) {
		const segment = raw.trim();
		if (!segment) continue;
		const tokens = segment.split(/\s+/u).map((token) => token.replace(/^['"]|['"]$/gu, ""));
		const first = (tokens[0] ?? "").split("/").pop()?.toLowerCase() ?? "";
		if (!first) continue;
		if (first === "git") {
			for (let index = 1; index < tokens.length; index++) {
				const token = tokens[index]!;
				if (["-C", "-c", "--git-dir", "--work-tree"].includes(token)) { index++; continue; }
				if (token.startsWith("-")) continue;
				if (CHECK_GIT_SUBCOMMANDS.has(token.toLowerCase())) return true;
				break;
			}
			continue;
		}
		if (CHECK_RUNNERS.has(first)) return true;
		if (first === "node" && tokens.includes("--test")) return true;
		if ((first === "python" || first === "python3") && tokens.includes("-m") && tokens.some((token) => ["pytest", "unittest"].includes(token.toLowerCase()))) return true;
		if (PACKAGE_MANAGERS.has(first)) {
			for (let index = 1; index < tokens.length; index++) {
				const token = tokens[index]!.toLowerCase();
				if (token === "test" || token === "t") return true;
				if (token === "run" || token === "run-script") {
					const script = tokens[index + 1];
					if (script !== undefined && CHECK_SCRIPT_NAME.test(script)) return true;
				}
				if (CHECK_RUNNERS.has(token)) return true;
			}
			continue;
		}
		if (first === "npx" || first === "exec") {
			if (tokens.slice(1).some((token) => CHECK_RUNNERS.has(token.split("/").pop()?.toLowerCase() ?? ""))) return true;
			continue;
		}
		if (first === "go" && tokens.slice(1).some((token) => ["test", "vet", "build"].includes(token.toLowerCase()))) return true;
		if ((first === "cargo" || first === "make" || first === "just") && tokens.slice(1).some((token) => ["test", "check", "build", "clippy", "lint"].includes(token.toLowerCase()))) return true;
		if (CHECK_SCRIPT_NAME.test(first)) return true;
	}
	return false;
}

export function emptyReceipt(): TurnReceipt {
	return { results: 0, commands: 0, failed: 0, unreadable: 0, changes: 0, checkAfterLastChange: false };
}

/** Fold one tool result into the turn's receipt; returns a new state. */
export function observeToolResult(result: ToolResultFacts, receipt: TurnReceipt): TurnReceipt {
	const details = (result.details ?? {}) as Details;
	const command = result.toolName === "bash";
	const commandWithoutResult = command && result.isError
		&& typeof details.code === "string" && BASH_NO_RESULT.has(details.code);
	const applied = result.details !== undefined
		&& details.actionFusion?.version === 1 && details.actionFusion.mutation === "applied";
	// An edit or write without `then_run` carries no actionFusion and throws on rejection.
	const bashMutation = command && bashCommandMutates(result.input)
		&& (!result.isError || BASH_MUTATION_SUCCESS.test(resultText(result.content)));
	const change = (MUTATION_TOOLS.has(result.toolName) && (applied || !result.isError)) || Boolean(bashMutation);
	const truncatedUnreadable = details.truncation?.truncated === true
		&& !hasSavedFullOutput(details, result.structuredContent, result.content);
	const unreadable = truncatedUnreadable
		|| (result.isError && !(command && !commandWithoutResult) && !applied);
	const failed = command && result.isError && details.code !== "aborted";
	return {
		results: receipt.results + 1,
		commands: receipt.commands + (command ? 1 : 0),
		failed: receipt.failed + (failed ? 1 : 0),
		unreadable: receipt.unreadable + (unreadable ? 1 : 0),
		changes: receipt.changes + (change ? 1 : 0),
		checkAfterLastChange: change
			? details.actionFusion?.followup === "succeeded"
			: receipt.checkAfterLastChange || (receipt.changes > 0 && ((!result.isError && READ_RESULT_TOOLS.has(result.toolName)) || (command && bashCommandChecks(result.input)))),
	};
}

/**
 * The line appended to the outgoing context, or `undefined` when no tool ran or
 * no evidence gap exists (all commands succeeded, outputs were readable, and any
 * file changes were followed by a check).
 */
export function receiptLine(receipt: TurnReceipt): string | undefined {
	if (receipt.results === 0) return undefined;
	const hasGap = receipt.failed > 0 || receipt.unreadable > 0 || (receipt.changes > 0 && !receipt.checkAfterLastChange);
	if (!hasGap) return undefined;
	const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
	const changes = receipt.changes > 0
		? plural(receipt.changes, "file change")
		: receipt.commands > 0 ? "no edit/write tool changes" : "no file changes";
	const parts = [
		plural(receipt.results, "tool result"),
		plural(receipt.commands, "command"),
		`${receipt.failed} failed`,
		`${plural(receipt.unreadable, "output")} unreadable`,
		changes,
	];
	if (receipt.changes > 0) parts.push(receipt.checkAfterLastChange ? "1 check after the last file change" : "no check after the last file change");
	return `Evidence receipt for this turn: ${parts.join(", ")}. Scope conclusions to it.`;
}