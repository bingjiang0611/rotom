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
 * "Unreadable" is deliberately narrow: output was truncated, or the tool failed
 * before producing a result. A grep that exits 1, or a command that exits 0 with
 * empty output, answered the question completely, so neither counts.
 */

export const RECEIPT_MESSAGE_TYPE = "evidence-receipt";

/** The subset of `tool_result` fields the accumulator reads. */
export type ToolResultFacts = {
	toolName: string;
	isError: boolean;
	details?: unknown;
};

export type TurnReceipt = {
	results: number;
	commands: number;
	failed: number;
	unreadable: number;
	changes: number;
	checkAfterLastChange: boolean;
};

const MUTATION_TOOLS = new Set(["edit", "write"]);
/**
 * bash throws these before any command result exists; every other bash outcome,
 * including a non-zero exit, carries output the model can read.
 */
const BASH_NO_RESULT = new Set(["command_timeout", "cwd_missing", "no_exit_code"]);

type Details = {
	code?: unknown;
	truncation?: { truncated?: unknown };
	actionFusion?: { version?: unknown; mutation?: unknown; followup?: unknown };
};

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
	const change = MUTATION_TOOLS.has(result.toolName) && (applied || !result.isError);
	const unreadable = details.truncation?.truncated === true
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
			: receipt.checkAfterLastChange || (command && receipt.changes > 0),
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
	const parts = [
		plural(receipt.results, "tool result"),
		plural(receipt.commands, "command"),
		`${receipt.failed} failed`,
		`${plural(receipt.unreadable, "output")} unreadable`,
		receipt.changes === 0 ? "no file changes" : plural(receipt.changes, "file change"),
	];
	if (receipt.changes > 0) parts.push(receipt.checkAfterLastChange ? "1 check after the last file change" : "no check after the last file change");
	return `Evidence receipt for this turn: ${parts.join(", ")}. Scope conclusions to it.`;
}