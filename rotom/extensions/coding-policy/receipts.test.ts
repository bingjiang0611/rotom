import assert from "node:assert/strict";
import test from "node:test";
import codingPolicy, { CODING_EXECUTION_HYGIENE_POLICY } from "./index.ts";
import { emptyReceipt, observeToolResult, RECEIPT_MESSAGE_TYPE, receiptLine, type ToolResultFacts } from "./receipts.ts";

const bashFailed = (code?: string): ToolResultFacts => ({
	toolName: "bash",
	isError: true,
	details: code === undefined ? { code: "nonzero_exit", exitCode: 1 } : { code },
});

function receiptOf(...results: ToolResultFacts[]) {
	return results.reduce((state, result) => observeToolResult(result, state), emptyReceipt());
}

test("command failure is a failed result with readable output", () => {
	const receipt = receiptOf(bashFailed());
	assert.equal(receipt.commands, 1);
	assert.equal(receipt.failed, 1);
	assert.equal(receipt.unreadable, 0, "a non-zero exit still returned output the model could read");
	assert.match(receiptLine(receipt) ?? "", /1 command, 1 failed, 0 outputs unreadable/u);
});

test("truncated or result-less output counts as unreadable, and only that", () => {
	const truncated = receiptOf({ toolName: "bash", isError: false, details: { truncation: { truncated: true } } });
	assert.equal(truncated.unreadable, 1);
	assert.equal(truncated.failed, 0, "successful truncated output is not a command failure");
	const noResult = receiptOf({ toolName: "read", isError: true, details: undefined });
	assert.equal(noResult.unreadable, 1);
	const timedOut = receiptOf(bashFailed("command_timeout"));
	assert.equal(timedOut.unreadable, 1, "a timeout has no command result");
	assert.equal(timedOut.failed, 1);
	// A grep that exits 1 answered the question: no match, not an unreadable result.
	const noMatch = receiptOf({ toolName: "bash", isError: true, details: { code: "nonzero_exit", exitCode: 1 } });
	assert.equal(noMatch.unreadable, 0);
	// Exit 0 with empty output is a complete answer too.
	const empty = receiptOf({ toolName: "bash", isError: false, details: {} });
	assert.equal(empty.unreadable, 0);
	assert.equal(empty.failed, 0);
});

test("a file change without a later check is reported, and a later clean command suppresses the receipt", () => {
	const edit: ToolResultFacts = { toolName: "edit", isError: false, details: {} };
	let receipt = receiptOf(edit);
	assert.equal(receipt.changes, 1);
	assert.equal(receipt.checkAfterLastChange, false);
	assert.match(receiptLine(receipt) ?? "", /no check after the last file change/u);
	receipt = receiptOf(edit, { toolName: "bash", isError: false, details: {} });
	assert.equal(receipt.checkAfterLastChange, true);
	assert.equal(receiptLine(receipt), undefined, "clean verified edit turn emits no tail receipt");
	// A failed check after an edit still emits the receipt because failed > 0.
	const editThenFailed = receiptOf(edit, bashFailed());
	assert.equal(editThenFailed.checkAfterLastChange, true);
	assert.match(receiptLine(editThenFailed) ?? "", /1 failed.*1 check after the last file change/u);
	// A later edit makes the earlier check stale again.
	receipt = receiptOf(edit, { toolName: "bash", isError: false, details: {} }, edit);
	assert.equal(receipt.checkAfterLastChange, false);
	assert.match(receiptLine(receipt) ?? "", /no check after the last file change/u);
	// then_run is a check that belongs to the same mutation.
	const thenRun: ToolResultFacts = { toolName: "write", isError: false, details: { actionFusion: { version: 1, mutation: "applied", followup: "succeeded" } } };
	assert.equal(receiptOf(thenRun).checkAfterLastChange, true);
	assert.equal(receiptLine(receiptOf(thenRun)), undefined, "clean write+then_run emits no tail receipt");
	const thenRunFailed: ToolResultFacts = { toolName: "write", isError: true, details: { actionFusion: { version: 1, mutation: "applied", followup: "failed" } } };
	assert.equal(receiptOf(thenRunFailed).checkAfterLastChange, false);
	assert.equal(receiptOf(thenRunFailed).unreadable, 0, "the applied mutation reported its own state");
	assert.match(receiptLine(receiptOf(thenRunFailed)) ?? "", /no check after the last file change/u);
});

test("clean read-only turns return undefined instead of tail noise", () => {
	const cleanRead = receiptOf({ toolName: "read", isError: false, details: {} });
	assert.equal(receiptLine(cleanRead), undefined);
	const cleanBash = receiptOf({ toolName: "bash", isError: false, details: {} });
	assert.equal(receiptLine(cleanBash), undefined);
	// Truncated read-only output still has an unreadable gap and emits a receipt.
	const truncated = receiptOf({ toolName: "bash", isError: false, details: { truncation: { truncated: true } } });
	assert.match(receiptLine(truncated) ?? "", /1 output unreadable/u);
});

test("grep without matches does not make the output unreadable", () => {
	const receipt = receiptOf(
		{ toolName: "bash", isError: false, details: {} },
		{ toolName: "bash", isError: true, details: { code: "nonzero_exit", exitCode: 1 } },
	);
	assert.equal(receipt.commands, 2);
	assert.equal(receipt.failed, 1);
	assert.equal(receipt.unreadable, 0);
	assert.equal(receiptLine(receipt)?.includes("unreadable"), true);
});

function harness() {
	const handlers = new Map<string, (event: any, ctx?: any) => any>();
	codingPolicy({ on(event: string, handler: (event: any, ctx?: any) => any) { handlers.set(event, handler); } } as any);
	const start = (selectedTools: string[]) => handlers.get("before_agent_start")!({ systemPrompt: "base", systemPromptOptions: { selectedTools, sections: {} } });
	const context = (messages: unknown[]) => handlers.get("context")!({ type: "context", messages });
	return { handlers, start, context };
}

test("the receipt is the last message and earlier messages keep their order", () => {
	const { handlers, start, context } = harness();
	start(["read", "bash", "edit"]);
	handlers.get("tool_result")!({ type: "tool_result", toolName: "bash", input: {}, content: [{ type: "text", text: "ok" }], isError: false, details: {} });
	handlers.get("tool_result")!({ type: "tool_result", toolName: "bash", input: {}, content: [{ type: "text", text: "boom" }], isError: true, details: { code: "nonzero_exit", exitCode: 1 } });
	const messages = [{ role: "user", content: "do it" }, { role: "assistant", content: "running" }, { role: "toolResult", content: "ok" }];
	const result = context(messages);
	assert.ok(result);
	assert.deepEqual(result.messages.slice(0, messages.length), messages, "nothing before the receipt changes");
	assert.equal(result.messages.length, messages.length + 1);
	const last = result.messages.at(-1);
	assert.equal(last.role, "custom");
	assert.equal(last.customType, RECEIPT_MESSAGE_TYPE);
	assert.match(last.content, /^Evidence receipt for this turn: 2 tool results, 2 commands, 1 failed, 0 outputs unreadable, no file changes\. Scope conclusions to it\.$/u);
});

test("a turn without tool calls gets no receipt, and neither does a non-coding session", () => {
	const coding = harness();
	coding.start(["bash"]);
	assert.equal(coding.context([{ role: "user", content: "hi" }]), undefined, "no tool calls, no receipt");
	const readOnly = harness();
	readOnly.start(["read"]);
	readOnly.handlers.get("tool_result")!({ type: "tool_result", toolName: "read", input: {}, content: [], isError: false, details: {} });
	assert.equal(readOnly.context([{ role: "user", content: "hi" }]), undefined, "the policy section is absent, so the line would be unexplained");
});

test("the policy states what the receipt line means", () => {
	assert.match(CODING_EXECUTION_HYGIENE_POLICY, /^- When this turn has failed commands, unreadable outputs, or file changes without a later check, a one-line evidence receipt is appended at the end of context/mu);
	assert.match(CODING_EXECUTION_HYGIENE_POLICY, /keep conclusions within that evidence\./u);
	for (const line of CODING_EXECUTION_HYGIENE_POLICY.split("\n").slice(1)) {
		assert.ok(line.startsWith("- "), `receipt rule must stay a flat bullet: ${line}`);
	}
});