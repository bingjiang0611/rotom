/**
 * Which tools a session actually called, and how much of their result text sits above a
 * source cap. Two questions the incident detectors cannot answer: how often a tool group that
 * is always loaded is used at all, and how much result text a cap would keep out of every
 * later request. Tool names and counts only, never arguments or result text.
 */
import type { SessionSummary } from "./harvest.ts";
import { isRecord, textOf } from "./harvest-text.ts";
import { messageOf, parseLines } from "./harvest-tree.ts";

/**
 * The bound `bash({ compact: true })` already uses. A byte limit one can explain, not a
 * token estimate.
 */
export const RESULT_CAP_BYTES = 8 * 1024;

/**
 * The first seven groups repeat the product's footprint map (`runtime/context-footprint.mjs`,
 * held equal by a test). The rest name tools that map leaves unclassified or that load on
 * demand. A tool in no group is reported under its own name.
 */
export const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
	core: ["read", "bash", "edit", "write"],
	Codemode: ["codemode"],
	"Deferred Tool Loader": ["search_tools"],
	Browser: ["browser_inspect", "browser_interact"],
	"Computer Use": ["find_roots", "observe_ui", "search_ui", "expand_ui", "inspect_ui", "act_ui", "read_text", "wait_for", "launch_browser", "navigate_browser", "evaluate_browser"],
	Subagent: ["subagent", "subagent_wait"],
	Ask: ["ask_user_question"],
	Goal: ["goal_continue", "goal_complete", "goal_blocked", "goal_wait"],
	Recall: ["context_recall", "obs_recall"],
	"Computer Use administration": ["manage_app", "manage_window", "clipboard", "system_surface", "cu_session"],
	"Browser Devtools": ["browser_devtools"],
};

const GROUP_OF = new Map(Object.entries(TOOL_GROUPS).flatMap(([group, names]) => names.map((name) => [name, group] as const)));

export function toolGroup(name: string): string {
	return GROUP_OF.get(name) ?? `other: ${name}`;
}

export type ToolUseCounts = {
	calls: number;
	results: number;
	/** UTF-8 bytes of result text as the session stored it, after the tool's own truncation. */
	bytes: number;
	/** Results longer than the cap, and the bytes of them that lie above it. */
	overCap: number;
	excessBytes: number;
	/**
	 * `bytes` and `excessBytes` weighted by the later requests that re-send the result: each
	 * assistant message below it on the session tree, up to the next compaction.
	 */
	carriedBytes: number;
	carriedExcessBytes: number;
};

export type ToolUseObservation = {
	sessionId: string;
	/** Assistant messages this session added; a forked file does not count its copied prefix again. */
	requests: number;
	tools: Record<string, ToolUseCounts>;
};

function emptyCounts(): ToolUseCounts {
	return { calls: 0, results: 0, bytes: 0, overCap: 0, excessBytes: 0, carriedBytes: 0, carriedExcessBytes: 0 };
}

/**
 * `seen` holds entry ids from earlier session files. A fork copies its parent's entries, so a
 * copied call or result is not counted again, while the requests the fork adds below a copied
 * result still count towards what that result was carried through.
 */
export function analyzeToolUse(lines: readonly string[], seen = new Set<string>()): ToolUseObservation | undefined {
	const { header, entries } = parseLines(lines);
	if (!header || typeof header.id !== "string") return undefined;

	// Session files are append-only, so a child always follows its parent: one reverse pass
	// gives every tool result the number of new requests below it. A compaction passes nothing
	// up, because the summary replaces what came before it.
	const below = new Map<string, number>();
	const laterRequests = new Map<string, number>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		const own = below.get(entry.id) ?? 0;
		below.delete(entry.id);
		const role = messageOf(entry)?.role;
		if (role === "toolResult") laterRequests.set(entry.id, own);
		if (entry.parentId === null || entry.type === "compaction") continue;
		const passedUp = own + (role === "assistant" && !seen.has(entry.id) ? 1 : 0);
		if (passedUp > 0) below.set(entry.parentId, (below.get(entry.parentId) ?? 0) + passedUp);
	}

	const tools: Record<string, ToolUseCounts> = {};
	const countsFor = (name: string) => (tools[name] ??= emptyCounts());
	let requests = 0;
	for (const entry of entries) {
		const known = seen.has(entry.id);
		seen.add(entry.id);
		const message = messageOf(entry);
		if (message?.role === "assistant" && !known) {
			requests++;
			for (const block of Array.isArray(message.content) ? message.content : []) {
				if (isRecord(block) && block.type === "toolCall" && typeof block.name === "string") countsFor(block.name).calls++;
			}
		}
		if (message?.role !== "toolResult") continue;
		const bytes = Buffer.byteLength(textOf(message.content), "utf8");
		const excess = Math.max(0, bytes - RESULT_CAP_BYTES);
		const later = laterRequests.get(entry.id) ?? 0;
		if (known && later === 0) continue;
		const counts = countsFor(typeof message.toolName === "string" ? message.toolName : "unknown");
		if (!known) {
			counts.results++;
			counts.bytes += bytes;
			if (excess > 0) counts.overCap++;
			counts.excessBytes += excess;
		}
		counts.carriedBytes += bytes * later;
		counts.carriedExcessBytes += excess * later;
	}
	return { sessionId: header.id, requests, tools };
}

export type ToolUseMetrics = {
	capBytes: number;
	/** Sessions with at least one tool call: the denominator of every share below. */
	sessions: number;
	requests: number;
	groups: { group: string; sessions: number; calls: number }[];
	tools: ({ tool: string; group: string; sessions: number } & ToolUseCounts)[];
	totals: Omit<ToolUseCounts, "calls">;
};

export function toolUseMetrics(observations: readonly ToolUseObservation[]): ToolUseMetrics {
	const groups = new Map<string, { group: string; sessions: number; calls: number }>();
	const tools = new Map<string, ToolUseMetrics["tools"][number]>();
	const totals = { results: 0, bytes: 0, overCap: 0, excessBytes: 0, carriedBytes: 0, carriedExcessBytes: 0 };
	let sessions = 0;
	for (const observation of observations) {
		const calledGroups = new Set<string>();
		for (const [tool, counts] of Object.entries(observation.tools)) {
			const group = toolGroup(tool);
			const row = tools.get(tool) ?? { tool, group, sessions: 0, ...emptyCounts() };
			if (counts.calls > 0) {
				row.sessions++;
				calledGroups.add(group);
				const groupRow = groups.get(group) ?? { group, sessions: 0, calls: 0 };
				groupRow.calls += counts.calls;
				groups.set(group, groupRow);
			}
			for (const key of ["calls", "results", "bytes", "overCap", "excessBytes", "carriedBytes", "carriedExcessBytes"] as const) row[key] += counts[key];
			for (const key of ["results", "bytes", "overCap", "excessBytes", "carriedBytes", "carriedExcessBytes"] as const) totals[key] += counts[key];
			tools.set(tool, row);
		}
		for (const group of calledGroups) groups.get(group)!.sessions++;
		if (calledGroups.size > 0) sessions++;
	}
	return {
		capBytes: RESULT_CAP_BYTES,
		sessions,
		requests: observations.reduce((sum, observation) => sum + observation.requests, 0),
		groups: [...groups.values()].sort((left, right) => right.sessions - left.sessions || right.calls - left.calls || left.group.localeCompare(right.group)),
		tools: [...tools.values()].sort((left, right) => right.carriedExcessBytes - left.carriedExcessBytes || right.bytes - left.bytes || left.tool.localeCompare(right.tool)),
		totals,
	};
}

function share(part: number, whole: number): string {
	return whole > 0 ? `${Math.round((part / whole) * 1000) / 10}%` : "N/A";
}

/** The report's tool-use section; names and counts only. */
export function renderToolUseSection(observations: readonly ToolUseObservation[], sessions: readonly SessionSummary[]): string[] {
	const metrics = toolUseMetrics(observations);
	const capKiB = metrics.capBytes / 1024;
	return [
		"## Tool use and result sizes",
		"",
		`${metrics.sessions} of ${sessions.length} sessions called at least one tool. A group counts once per session that called any of its tools; this shows what was called, not what was loaded, so a loaded group nobody called is simply absent.`,
		"",
		"| Tool group | Sessions | Share of tool-using sessions | Calls |",
		"| --- | ---: | ---: | ---: |",
		...metrics.groups.map((row) => `| ${row.group} | ${row.sessions} | ${share(row.sessions, metrics.sessions)} | ${row.calls} |`),
		"",
		`Result text above ${capKiB} KiB: ${metrics.totals.excessBytes} of ${metrics.totals.bytes} bytes (${share(metrics.totals.excessBytes, metrics.totals.bytes)}) in ${metrics.totals.overCap} of ${metrics.totals.results} results. Weighted by the later requests that re-send each result: ${share(metrics.totals.carriedExcessBytes, metrics.totals.carriedBytes)}.`,
		"",
		"The weighted share counts every assistant message below a result up to the next compaction. It ignores the recent tail a compaction keeps and the pointers Compaction Offload swaps in, and it is bytes, not provider tokens or cost: read it as which tool to look at first, not as a saving.",
		"",
		`| Tool | Results | Result bytes | Over ${capKiB} KiB | Bytes above the cap | Share of its bytes | Share of all weighted bytes above the cap |`,
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
		...metrics.tools.filter((row) => row.results > 0).slice(0, 15).map((row) => `| ${row.tool} | ${row.results} | ${row.bytes} | ${row.overCap} | ${row.excessBytes} | ${share(row.excessBytes, row.bytes)} | ${share(row.carriedExcessBytes, metrics.totals.carriedExcessBytes)} |`),
		"",
	];
}
