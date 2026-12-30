import type { SessionEntry } from "../session-manager.ts";

/**
 * A usage receipt or a prepared summary depends on the prefix ending at its own
 * anchor. Recovery may omit a later failed reply with no content (and thus no
 * tool calls to pair). Only the first omission of such a reply is harmless.
 */
export function isHistoryCurrent(branch: readonly SessionEntry[], anchorIndex: number): boolean {
	if (!branch[anchorIndex]) return false;
	let emptyFailures: Set<string> | undefined;
	for (let i = anchorIndex + 1; i < branch.length; i++) {
		const entry = branch[i];
		if (entry.type === "compaction" || entry.type === "model_change") return false;
		if (entry.type === "context_edit") {
			if (entry.replacement !== null || !emptyFailures?.delete(entry.targetId)) return false;
		} else if (entry.type === "message") {
			const { message } = entry;
			if (
				message.role === "assistant" &&
				message.stopReason === "error" &&
				Array.isArray(message.content) &&
				message.content.length === 0
			) {
				emptyFailures ??= new Set();
				emptyFailures.add(entry.id);
			}
		}
	}
	return true;
}
