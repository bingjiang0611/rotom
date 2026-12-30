import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentTools } from "@earendil-works/pi-ai";
import type { Extension, ExtensionHandler } from "../extensions/types.ts";
import type { SessionEntry, SessionProjection } from "../session-manager.ts";

type PreviewResult = Extract<AgentMessage, { role: "toolResult" }>;
type PreviewMessage = PreviewResult | { role: Exclude<AgentMessage["role"], "toolResult"> };
type PreviewEntry =
	| { id: string; type: "message"; message: { role: "toolResult"; toolCallId: string } }
	| { type: "context_edit"; targetId: string };

export interface CompactionProjectionEvent {
	type: "session_compaction_projection";
	sessionId: string;
	branchEntries: readonly PreviewEntry[];
	getCustomEntries(customType: string): readonly { type: "custom"; customType: string; data: unknown }[];
	messages: readonly PreviewMessage[];
	canCallTool: (name: string) => boolean;
	/** Ignore the prior measured size for this preview if an old short view can no longer be served. */
	invalidateUsage?: () => void;
	/** Speculative admission must never wait on the filesystem. */
	memoryOnly?: boolean;
}

export interface OffloadReceipt {
	entryId: string;
	estimatedTokensAfter: number;
}

export type OffloadCommit = (snapshot: {
	messages: readonly AgentMessage[];
	contextWindow: number;
	usageEntryId: string | null;
	canCallTool: (name: string) => boolean;
	isCurrent: () => boolean;
}) => Promise<OffloadReceipt | undefined>;

export interface SessionCompactDeferredEvent extends OffloadReceipt {
	type: "session_compact_deferred";
	reason: "threshold";
	tokensBefore: number;
}

// An ambient overload on the runner would erase its generic emit signature in the SDK .d.ts.
export interface DeferredEmitter {
	emit(event: SessionCompactDeferredEvent): Promise<undefined>;
}

declare module "../extensions/types.ts" {
	interface SessionBeforeCompactEvent {
		/** Register a commit for the default threshold path only. Vetoes and custom results win first. */
		deferOffload?: (commit: OffloadCommit) => void;
	}
	interface ToolDefinition {
		/** A branch-local history reader that accepts @entryId references. */
		readsHistoryById?: boolean;
	}
	interface ExtensionAPI {
		on(
			event: "session_compaction_projection",
			handler: (event: CompactionProjectionEvent) => readonly PreviewMessage[],
		): () => void;
		on(event: "session_compact_deferred", handler: ExtensionHandler<SessionCompactDeferredEvent>): () => void;
	}
}

// Keep the provider transcript, original entries and unrelated extension data out of preview hooks.
// Text is immutable: copy its wrapper only. Never copy raw image buffers or provider-private blocks.
function forPreview(m: AgentMessage): PreviewMessage {
	if (m.role !== "toolResult") return { role: m.role };
	const { toolName, toolCallId, timestamp, isError, content, details, nestedCalls } = m;
	const base = { role: m.role, toolName, toolCallId, timestamp };
	if (isError || !content.every((p) => p.type === "text")) return { ...base, isError: true, content: [] };
	return {
		...base,
		isError: false,
		content: content.map((p) => ({ type: "text", text: p.text })),
		nestedCalls: structuredClone(nestedCalls),
		get details() {
			return structuredClone(details);
		},
	};
}

/** A sizing view may substitute text results only. The normal context hook owns storage and sending. */
export function projectForCompaction(
	projection: SessionProjection & { receiptInvalid?: boolean },
	extensions: readonly Extension[],
	snapshot: Pick<CompactionProjectionEvent, "sessionId" | "canCallTool" | "memoryOnly"> & {
		branchEntries: readonly SessionEntry[];
	},
): SessionProjection & { receiptInvalid?: boolean } {
	let messages = projection.messages;
	let expanded = false;
	const canCallTool = (name: string) => {
		const active = snapshot.canCallTool(name);
		if (!active && !expanded) {
			// A former short view may expand back to full results when recall is disabled.
			const end = messages.findLastIndex(
				(m) =>
					m.role === "assistant" &&
					m.stopReason !== "error" &&
					m.stopReason !== "aborted" &&
					m.usage?.totalTokens > 0,
			);
			if (end >= 0) expanded = getCurrentTools(messages.slice(0, end)).some((t) => t.name === name);
		}
		return active;
	};
	for (const extension of extensions) {
		for (const handler of extension.handlers.get("session_compaction_projection") ?? []) {
			try {
				const originalParts = messages.map(forPreview);
				const event: CompactionProjectionEvent = {
					type: "session_compaction_projection",
					sessionId: snapshot.sessionId,
					memoryOnly: snapshot.memoryOnly,
					canCallTool,
					invalidateUsage: () => {
						expanded = true;
					},
					messages: originalParts.slice(),
					branchEntries: snapshot.branchEntries.flatMap<PreviewEntry>((e) => {
						if (e.type === "context_edit") return [{ type: "context_edit", targetId: e.targetId }];
						if (e.type !== "message" || e.message.role !== "toolResult") return [];
						return [
							{ type: "message", id: e.id, message: { role: "toolResult", toolCallId: e.message.toolCallId } },
						];
					}),
					getCustomEntries: (customType) =>
						snapshot.branchEntries.flatMap((e) =>
							e.type === "custom" && e.customType === customType
								? [{ type: "custom" as const, customType, data: structuredClone(e.data) }]
								: [],
						),
				};
				const next: unknown = handler(event);
				if (next === event.messages) continue;
				if (next instanceof Promise) void next.catch(() => {});
				if (!Array.isArray(next) || next.length !== messages.length) return { ...projection, receiptInvalid: true };
				messages = messages.map((original, i) => {
					const shown = next[i] as PreviewMessage;
					if (originalParts[i] === shown) return original;
					if (
						original.role !== "toolResult" ||
						shown?.role !== "toolResult" ||
						original.toolCallId !== shown.toolCallId ||
						original.toolName !== shown.toolName ||
						original.isError ||
						!original.content.every((p) => p.type === "text") ||
						!Array.isArray(shown.content) ||
						shown.content.length === 0 ||
						!shown.content.every((p) => p.type === "text" && typeof p.text === "string")
					)
						throw new Error("Invalid result projection");
					return { ...original, content: shown.content.map((p) => ({ ...p })) };
				});
			} catch {
				return { ...projection, receiptInvalid: true };
			}
		}
	}
	if (expanded) projection = { ...projection, receiptInvalid: true };
	if (messages === projection.messages) return projection;
	let start = 0;
	const entries = projection.entries.map((entry) => {
		const from = start;
		start += entry.messages.length;
		return entry.messages.some((message, i) => message !== messages[from + i])
			? { ...entry, messages: messages.slice(from, start) }
			: entry;
	});
	return { ...projection, entries, messages };
}
