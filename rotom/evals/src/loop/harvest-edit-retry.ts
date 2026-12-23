/**
 * Edit-retry bookkeeping for one session branch. Tracks the last genuine edit failure per path so
 * a retry can be flagged, while schema/validation errors and one-shot recovery after a coding-policy
 * repair hint stay out of the signal.
 */
import { toolErrorCategory } from "./harvest-signals.ts";

export const READ_TOOLS = new Set(["read", "obs_recall"]);
export const EDIT_TOOLS = new Set(["edit", "write", "multi_edit", "apply_patch"]);

const REPAIR_HINT_MARKER = "Repair hint:";
const SCHEMA_VALIDATION_ERROR = /validation failed for tool\b|invalid arguments? for tool\b|invalid argument\b|schema validation|type validation|arguments? (?:rejected|invalid)/iu;

export function isSchemaValidationError(text: string): boolean {
	return SCHEMA_VALIDATION_ERROR.test(text) || toolErrorCategory(text) === "invalid-arguments";
}

export type EditRetryIncident = {
	entryId: string;
	timestamp: string;
	detail: { tool: string; failedAt: string };
};

type EntryRef = { id: string; timestamp: string };

export class EditRetryTracker {
	private readonly failedEditPaths = new Map<string, { entryId: string; repairHint: boolean }>();
	private readonly pendingRepairRetries = new Map<string, { path: string; tool: string; callEntryId: string; timestamp: string; failedAt: string }>();

	clear(): void {
		this.failedEditPaths.clear();
		this.pendingRepairRetries.clear();
	}

	/** Record a tool call against a failed edit path; returns an incident for an unassisted retry. */
	onToolCall(id: string, name: string, path: string | undefined, entry: EntryRef): EditRetryIncident | undefined {
		if (!path) return undefined;
		if (READ_TOOLS.has(name)) {
			this.failedEditPaths.delete(path);
			return undefined;
		}
		if (!EDIT_TOOLS.has(name)) return undefined;
		const failed = this.failedEditPaths.get(path);
		if (!failed) return undefined;
		this.failedEditPaths.delete(path);
		if (failed.repairHint) {
			this.pendingRepairRetries.set(id, { path, tool: name, callEntryId: entry.id, timestamp: entry.timestamp, failedAt: failed.entryId });
			return undefined;
		}
		return { entryId: entry.id, timestamp: entry.timestamp, detail: { tool: name, failedAt: failed.entryId } };
	}

	/** Judge a tool result; a repair-hint retry only becomes an incident if it fails again. */
	onToolResult(toolCallId: string | undefined, toolName: string, callPath: string | undefined, resultText: string, entryId: string, genuineFailure: boolean): EditRetryIncident | undefined {
		const pending = toolCallId ? this.pendingRepairRetries.get(toolCallId) : undefined;
		if (toolCallId) this.pendingRepairRetries.delete(toolCallId);
		if (pending) {
			if (!EDIT_TOOLS.has(toolName) || !genuineFailure) return undefined;
			this.failedEditPaths.set(pending.path, { entryId: pending.callEntryId, repairHint: resultText.includes(REPAIR_HINT_MARKER) });
			return { entryId: pending.callEntryId, timestamp: pending.timestamp, detail: { tool: pending.tool, failedAt: pending.failedAt } };
		}
		if (genuineFailure && callPath && EDIT_TOOLS.has(toolName)) {
			this.failedEditPaths.set(callPath, { entryId, repairHint: resultText.includes(REPAIR_HINT_MARKER) });
		}
		return undefined;
	}
}
