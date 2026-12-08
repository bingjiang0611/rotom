/**
 * Session fixtures shared by the harvest test files: a linear entry chain, the message shapes the
 * detectors read, and the same `analyze` wrapper. Text and ids are invented, never taken from a
 * session on this machine.
 */
import { analyzeSession } from "../src/loop/harvest.ts";

let counter = 0;
export type Line = Record<string, unknown>;

export function session(lines: Line[]): string[] {
	return [JSON.stringify({ type: "session", version: 3, id: "s-1", timestamp: "2026-11-03T10:00:00.000Z", cwd: "/work/app" }), ...lines.map((line) => JSON.stringify(line))];
}

/** Linear chain: each entry's parent is the previous one unless given. */
export function chain(messages: (Record<string, unknown> & { entryType?: string })[]): Line[] {
	let parentId: string | null = null;
	return messages.map((item) => {
		const id = `e${++counter}`;
		const { entryType, ...rest } = item;
		const entry: Line = entryType ? { type: entryType, id, parentId, timestamp: `2026-11-03T10:${String(counter % 60).padStart(2, "0")}:00.000Z`, ...rest } : { type: "message", id, parentId, timestamp: `2026-11-03T10:${String(counter % 60).padStart(2, "0")}:00.000Z`, message: rest };
		parentId = id;
		return entry;
	});
}

export const user = (text: string) => ({ role: "user", content: text, timestamp: 0 });
export const reply = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason, provider: "qoder", model: "dfmodel", timestamp: 0 });
export const call = (id: string, name: string, args: Record<string, unknown>) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", provider: "qoder", model: "dfmodel", timestamp: 0 });
export const result = (id: string, name: string, isError: boolean, text = "ok") => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: 0 });

export function analyze(lines: Line[], excerpts = true, traceLines?: string[]) {
	const analyzed = analyzeSession(session(lines), { sessionFile: "/s.jsonl", excerpts, traceLines });
	if (!analyzed) throw new Error("not a session");
	return analyzed;
}