/**
 * Shared utilities for compaction and branch summarization.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type Message } from "@earendil-works/pi-ai";
import { convertToLlm } from "../messages.ts";
import { sliceHead, sliceTail } from "../tools/truncate.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Maximum read-only file paths carried into a compaction checkpoint. */
export const MAX_READ_FILES = 40;

export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}

/**
 * Extract file operations from tool calls in an assistant message, or from the nested calls
 * recorded on a tool result.
 */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	if (message.role === "toolResult") {
		// Calls made from codemode scripts are recorded on the script's result.
		for (const call of message.nestedCalls?.calls ?? []) addFileOp(call.name, call.arguments, fileOps);
		return;
	}
	if (message.role !== "assistant") return;
	if (!("content" in message) || !Array.isArray(message.content)) return;

	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "toolCall") continue;
		if (!("arguments" in block) || !("name" in block)) continue;
		addFileOp(block.name, block.arguments as Record<string, unknown> | undefined, fileOps);
	}
}

function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: FileOperations): void {
	if (toolName === "read") {
		if (typeof args?.path === "string") fileOps.read.add(args.path);
		if (Array.isArray(args?.files)) {
			for (const entry of args.files) {
				const entryPath = entry !== null && typeof entry === "object" ? (entry as { path?: unknown }).path : undefined;
				if (typeof entryPath === "string") fileOps.read.add(entryPath);
			}
		}
		return;
	}
	const path = typeof args?.path === "string" ? args.path : undefined;
	if (!path) return;
	switch (toolName) {
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
	}
}

/**
 * Compute final file lists from file operations.
 * Returns readFiles (files only read, not modified) and modifiedFiles.
 */
export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	// Insertion order is chronological; keep only the most recent bounded tail of read-only files.
	const recentReads = [...fileOps.read].filter((f) => !modified.has(f)).slice(-MAX_READ_FILES);
	const readFiles = recentReads.sort();
	// Modified files are always preserved; they are the handoff contract.
	const modifiedFiles = [...modified].sort();
	return { readFiles, modifiedFiles };
}

/**
 * Format file operations as XML tags for summary.
 */
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) {
		sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	}
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}
	if (sections.length === 0) return "";
	return `\n\n${sections.join("\n\n")}`;
}

// ============================================================================
// Message Serialization
// ============================================================================

/** Maximum characters for a tool result in serialized summaries. */
const TOOL_RESULT_MAX_CHARS = 2000;
/** Maximum characters for one tool call's serialized arguments in summaries. */
const TOOL_CALL_ARGS_MAX_CHARS = 2000;

/**
 * Truncate text to a maximum character length for summarization.
 * Keeps both the beginning and the end: command output puts the failure, exit
 * status, and test totals last, so a head-only cut dropped exactly the part a
 * summary needs.
 */
function truncateForSummary(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const headChars = Math.ceil(maxChars / 2);
	const tailChars = maxChars - headChars;
	const truncatedChars = text.length - maxChars;
	// sliceHead/sliceTail never cut a surrogate pair in half.
	const head = sliceHead(text, headChars);
	const tail = tailChars > 0 ? sliceTail(text, tailChars) : "";
	return `${head}\n\n[... ${truncatedChars} characters truncated ...]\n\n${tail}`;
}

/**
 * Serialize LLM messages to text for summarization.
 * This prevents the model from treating it as a conversation to continue.
 * Call convertToLlm() first to handle custom message types.
 *
 * Tool results and tool call arguments are truncated (head and tail kept) to
 * keep the summarization request within reasonable token budgets. Full content
 * is not needed for summarization.
 *
 * Thinking is omitted. Providers return summaries of the real reasoning, and
 * replayed thinking is often not part of the model's live context: for example,
 * a block that does not match its request is dropped. Including it can make the
 * summarization request larger than the context it summarizes. Visible text,
 * tool calls, and tool results record what happened.
 */
export function serializeConversation(messages: Message[]): string {
	const parts: string[] = [];

	for (const msg of messages) {
		if (msg.role === "user") {
			const content = contentText(msg.content, "");
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const toolCalls: string[] = [];

			for (const block of msg.content) {
				if (block.type === "toolCall") {
					const args = block.arguments as Record<string, unknown>;
					const argsStr = Object.entries(args)
						.map(([k, v]) => `${k}=${JSON.stringify(v)}`)
						.join(", ");
					// Write/edit payloads can be whole files; the result and later turns
					// record what happened, so bound the call text like a tool result.
					toolCalls.push(`${block.name}(${truncateForSummary(argsStr, TOOL_CALL_ARGS_MAX_CHARS)})`);
				}
			}

			if (msg.content.some((block) => block.type === "text")) {
				parts.push(`[Assistant]: ${contentText(msg.content)}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			}
		} else if (msg.role === "toolResult") {
			const content = contentText(msg.content, "");
			if (content) {
				parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`);
			}
		}
	}

	return parts.join("\n\n");
}

/**
 * Serialize session messages for summarization.
 *
 * convertToLlm() turns extension messages into user messages, so the plain
 * serializer labeled them `[User]`. Summarizers then recorded injected runtime
 * context (for example a Goal-mode contract) as the user's own goals and
 * constraints. Extension messages keep their own label here.
 */
export function serializeMessagesForSummary(messages: AgentMessage[]): string {
	const parts: string[] = [];
	for (const message of messages) {
		if (message.role === "custom") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[Extension message (${message.customType})]: ${text}`);
			continue;
		}
		const serialized = serializeConversation(convertToLlm([message]));
		if (serialized) parts.push(serialized);
	}
	return parts.join("\n\n");
}

/**
 * Rules shared by every summarization prompt. Long tasks stalled after a
 * compaction rewrote "don't stop until it is done" away because the latest user
 * message was a status question.
 */
export const SUMMARY_SOURCE_RULES = `Standing user directives about scope, autonomy, or delivery (for example "don't stop until X is done" or "deliver everything at the end") belong in Constraints & Preferences, in the user's own words. They stay in force until the user revokes or replaces them or the work they cover is done; a later status question, a finished milestone, or a pause does not revoke them.
[Extension message] entries are runtime context injected by extensions, not something the user said. Do not record them as the user's goals, constraints, or preferences.`;

// ============================================================================
// Summarization System Prompt
// ============================================================================

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
