import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piRuntimeDriftDiagnosis } from "./pi-runtime-drift.ts";
import { emptyReceipt, observeToolResult, RECEIPT_MESSAGE_TYPE, receiptLine } from "./receipts.ts";
import { toolErrorRepairHint } from "./repair-hints.ts";

export const CODING_EXECUTION_HYGIENE_POLICY = `Coding execution hygiene:
- Establish the exact target Git repository root and cwd before the first code command or edit instead of assuming an aggregate launcher workspace is the target repo; check actual paths and package.json scripts before using them.
- Read enough surrounding context for a unique edit match; after a failed edit, use its location hint to re-read current text and rebuild the match.
- After a timeout or failure, inspect partial output, process state, and the target before retrying. A failed response can follow an applied write or then_run mutation: inspect the target instead of replaying an applied mutation.
- Preserve exit status when filtering output; keep noisy check output bounded while retaining the full log to inspect failures.
- Scope completion claims to the verified scenario, artifact, and version, reporting unverified limits and commit/install/push status separately; unproven business outcomes remain unknown.
- Sampling, counts, summaries, and head/tail excerpts are not a full read: finish pagination before claiming full-content coverage, or state the inspected scope.
- When this turn has failed commands, unreadable outputs, or file changes without a later check, a one-line evidence receipt is appended at the end of context; keep conclusions within that evidence.`;

// The evidence rules above say what not to claim; this says when not to stop.
export const FOLLOW_THROUGH_POLICY = `Investigation follow-through:
- The user's goal, not the first plausible explanation, is the finish line (answer simple questions directly). Before ending a turn, resolve checkable open questions inside the request with available tools, or report blockers with what was tried and the exact missing access, system, or decision.
- Follow the call chain, config, and remaining source pages to deciding evidence instead of stopping at "possibly A or B" or a partial read.
- Continue through authorized next steps, including edits and tests when requested. Standing instructions to keep working until done persist across turns and compaction until revoked or complete; a status question or milestone does not revoke them—answer briefly and resume. If authorized work was blocked by a changeable condition, re-check it once on a later status or continuation prompt and proceed if unblocked, without expanding scope or making unauthorized external writes.
- After repeated failures on the same approach, change approach instead of repeating the call.
- Stop and ask only for user-owned decisions, missing access, or unauthorized actions (external writes, deploys, cost, data loss). Close any open item (unfixed diagnosed bug, pending-confirmation plan item, blocker) with a concrete owner and next action or question.`;

// Kept separate from the hygiene constant because evals parse that one as flat rule bullets.
export const FINAL_REPORT_POLICY = `Final report:
- Scale the reply to the task: answer simple questions directly; after edits, investigations, or verification, give a concise structured summary without filler.
- Lead with the outcome and verification scope (e.g., unit tests pass; real device unverified).
- Cover only what applies: changes made (purpose, user-visible effect, files), verification run (commands, results, unrelated failures separated), unverified paths or limitations (label code-reading inference as unverified), and final state (commit/push/install status, leftover processes/artifacts). Use a table when three or more items share fields.
- End with concrete next steps or decisions needed whenever work remains open (unfixed bug, open plan item, blocker), stating whether approval is needed; omit when complete.`;

const CODING_TOOLS = new Set(["bash", "edit", "write"]);

// Read the producer's versioned evidence, never infer effects from display text.
// Tool-reported execution evidence is not file readback or business verification.
export function codingResultPhases(event: { toolName: string; input: Record<string, unknown>; details?: unknown; isError: boolean }) {
	const { toolName, input } = event;
	if ((toolName !== "edit" && toolName !== "write") || !input.then_run) return undefined;
	const phases = (event.details as { actionFusion?: { version?: unknown; mutation?: unknown; followup?: unknown } } | undefined)?.actionFusion;
	if (phases?.version !== 1 || phases.mutation !== "applied"
		|| (phases.followup !== "succeeded" && phases.followup !== "failed" && phases.followup !== "skipped")
		|| event.isError !== (phases.followup !== "succeeded")) return undefined;
	return { mutation: "applied" as const, followup: phases.followup, source: "tool-reported" as const };
}

/** System prompt section that carries the policy; rendered as `<coding_policy>…</coding_policy>`. */
export const CODING_POLICY_SECTION = "coding_policy";
export const CODING_POLICY_TEXT = `${CODING_EXECUTION_HYGIENE_POLICY}\n\n${FOLLOW_THROUGH_POLICY}\n\n${FINAL_REPORT_POLICY}`;

export default function codingPolicy(pi: ExtensionAPI): void {
	// Contribute a named section instead of returning `systemPrompt`. A returned prompt
	// becomes Pi's forced prompt, which collapses every system message into one leading
	// block: section patches stop working, any tool loadout change rewrites the whole
	// cached prefix, and later handlers' section edits are silently overridden.
	// The receipt rides the same gate as the policy: a session without coding tools
	// gets neither the rule that explains the line nor the line itself.
	let receiptActive = false;
	let receipt = emptyReceipt();
	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		const selectedTools = Array.isArray(options?.selectedTools) ? options.selectedTools : [];
		// One receipt per run, reset here rather than at `turn_start`: Pi emits a turn
		// for every assistant response inside one run, so a turn-scoped reset would
		// empty the receipt before the request that answers after the tools.
		receipt = emptyReceipt();
		receiptActive = Boolean(options) && selectedTools.some((tool) => CODING_TOOLS.has(tool));
		if (!options || !receiptActive) return undefined;
		(options.sections ??= {})[CODING_POLICY_SECTION] = CODING_POLICY_TEXT;
		return undefined;
	});
	// Append the receipt after every earlier message. Those bytes stay identical
	// between requests, so a receipt that grows or changes cannot invalidate the
	// provider's cached prefix. This hook returns a request transcript only: the
	// line is never written to session history.
	pi.on("context", (event) => {
		if (!receiptActive) return undefined;
		const line = receiptLine(receipt);
		if (!line) return undefined;
		return { messages: [...event.messages, { role: "custom" as const, customType: RECEIPT_MESSAGE_TYPE, content: line, display: false, details: { ...receipt }, timestamp: 0 }] };
	});
	// Attach evidence to the two coding failures that otherwise dead-end into a
	// blind retry. The hint is additive: original tool output and isError stay.
	pi.on("tool_result", (event, ctx) => {
		if (receiptActive) receipt = observeToolResult(event, receipt);
		const phases = codingResultPhases(event);
		if (phases) return {
			details: { ...event.details, codingPhases: phases },
			...(phases.followup !== "succeeded" ? { content: [...event.content, { type: "text" as const, text: "The tool reports that the file mutation was applied; then_run failed or was skipped. Inspect the command error and current file. Do not replay the successful mutation or treat it as rolled back. Command exit status is not business verification." }] } : {}),
		};
		if (!event.isError) return undefined;
		const hint = toolErrorRepairHint(event.toolName, event.input, event.content, ctx?.cwd);
		if (!hint) return undefined;
		return { content: [...event.content, { type: "text" as const, text: hint }] };
	});
	// Re-attribute the one runtime failure whose raw message names a file instead
	// of the cause. Everything else keeps its provider-reported error verbatim.
	pi.on("message_end", (event) => {
		const message = event.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
		if (!message || message.role !== "assistant" || message.stopReason !== "error") return undefined;
		const diagnosis = piRuntimeDriftDiagnosis(message.errorMessage);
		if (!diagnosis) return undefined;
		return { message: { ...event.message, errorMessage: diagnosis } };
	});
}
