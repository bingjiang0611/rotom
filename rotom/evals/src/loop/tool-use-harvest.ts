/**
 * Which tools a session actually called, and how much of their result text sits above a
 * source cap. Two questions the incident detectors cannot answer: how often a tool group that
 * is always loaded is used at all, and how much result text a cap would keep out of every
 * later request. Tool names and counts only, never arguments or result text.
 */
import type { SessionSummary } from "./harvest.ts";
import { isRecord, textOf } from "./harvest-text.ts";
import { type Message, messageOf, parseLines } from "./harvest-tree.ts";

/**
 * The bound `bash({ compact: true })` already uses. A byte limit one can explain, not a
 * token estimate.
 */
export const RESULT_CAP_BYTES = 8 * 1024;

/**
 * Observation Pack, on by default in the product, already acts on large results: a successful,
 * text-only result above 10 KiB is sent in full for two requests and then replaced in the
 * request by a short placeholder. The session keeps the original, so the stored bytes alone
 * overstate what later requests carry. These mirror the package's `THRESHOLD_BYTES` and
 * `FULL_SENDS` (held equal by a test); the placeholder size is its 1 KiB excerpt plus header,
 * rounded up.
 */
export const PACK_THRESHOLD_BYTES = 10 * 1024;
export const PACK_FULL_SENDS = 2;
export const PACK_PLACEHOLDER_BYTES = 1536;

/**
 * The first seven groups repeat the product's footprint map (`runtime/context-footprint.mjs`,
 * held equal by a test). The rest name tools that map leaves unclassified or that load on
 * demand. A tool in no group is reported under its own name.
 */
export const TOOL_GROUPS: Readonly<Record<string, readonly string[]>> = {
	core: ["read", "bash", "edit", "write"],
	Codemode: ["codemode"],
	"Deferred Tool Loader": ["search_tools"],
	Browser: ["browser_inspect", "browser_interact", "browser_execute"],
	"Computer Use": ["find_roots", "observe_ui", "search_ui", "expand_ui", "inspect_ui", "act_ui", "read_text", "wait_for", "launch_browser", "navigate_browser", "evaluate_browser"],
	Subagent: ["subagent", "subagent_wait", "subagent_supervisor"],
	Ask: ["ask_user_question"],
	Goal: ["goal_continue", "goal_complete", "goal_blocked", "goal_wait"],
	Background: ["job_start", "job_status", "job_stop"],
	Recall: ["context_recall", "obs_recall"],
	"Task List": ["update_steps"],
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
	/** Over-cap results that failed. Observation Pack leaves a failed result in place. */
	overCapErrors: number;
	/** Over-cap results Observation Pack replaces after its two full sends. */
	overCapPacked: number;
	/**
	 * `bytes` and `excessBytes` as stored, weighted by the later requests that would re-send
	 * the result: each assistant message below it on the session tree, up to the next compaction.
	 */
	carriedBytes: number;
	carriedExcessBytes: number;
	/**
	 * The same weighting with Observation Pack applied: a packed result counts in full for its
	 * first two later requests and as a placeholder, which is under the cap, after that.
	 */
	carriedBytesAfterPack: number;
	carriedExcessBytesAfterPack: number;
};

export type ToolUseObservation = {
	sessionId: string;
	/** Assistant messages this session added; a forked file does not count its copied prefix again. */
	requests: number;
	tools: Record<string, ToolUseCounts>;
};

function emptyCounts(): ToolUseCounts {
	return { calls: 0, results: 0, bytes: 0, overCap: 0, excessBytes: 0, overCapErrors: 0, overCapPacked: 0, carriedBytes: 0, carriedExcessBytes: 0, carriedBytesAfterPack: 0, carriedExcessBytesAfterPack: 0 };
}

const COUNT_KEYS = Object.keys(emptyCounts()) as (keyof ToolUseCounts)[];

/** What Observation Pack's `isPureTextResult` and size threshold select. */
function isPacked(message: Message, bytes: number): boolean {
	return message.isError !== true && bytes > PACK_THRESHOLD_BYTES && Array.isArray(message.content) && message.content.every((block) => isRecord(block) && block.type === "text");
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
		const packed = isPacked(message, bytes);
		if (!known) {
			counts.results++;
			counts.bytes += bytes;
			counts.excessBytes += excess;
			if (excess > 0) {
				counts.overCap++;
				if (message.isError === true) counts.overCapErrors++;
				if (packed) counts.overCapPacked++;
			}
		}
		counts.carriedBytes += bytes * later;
		counts.carriedExcessBytes += excess * later;
		// A fork's copied result has usually spent its two full sends in the parent; counting
		// them again here errs towards showing more left over, not less.
		const fullSends = packed ? Math.min(later, PACK_FULL_SENDS) : later;
		counts.carriedBytesAfterPack += bytes * fullSends + PACK_PLACEHOLDER_BYTES * (later - fullSends);
		counts.carriedExcessBytesAfterPack += excess * fullSends;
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
	const { calls: _calls, ...totals } = emptyCounts();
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
			for (const key of COUNT_KEYS) {
				row[key] += counts[key];
				if (key !== "calls") totals[key] += counts[key];
			}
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
		tools: [...tools.values()].sort((left, right) => right.carriedExcessBytesAfterPack - left.carriedExcessBytesAfterPack || right.bytes - left.bytes || left.tool.localeCompare(right.tool)),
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
	const packKiB = PACK_THRESHOLD_BYTES / 1024;
	const { totals } = metrics;
	return [
		"## Tool use and result sizes",
		"",
		`${metrics.sessions} of ${sessions.length} sessions called at least one tool. A group counts once per session that called any of its tools; this shows what was called, not what was loaded, so a loaded group nobody called is simply absent.`,
		"",
		"| Tool group | Sessions | Share of tool-using sessions | Calls |",
		"| --- | ---: | ---: | ---: |",
		...metrics.groups.map((row) => `| ${row.group} | ${row.sessions} | ${share(row.sessions, metrics.sessions)} | ${row.calls} |`),
		"",
		`Result text above ${capKiB} KiB as stored: ${totals.excessBytes} of ${totals.bytes} bytes (${share(totals.excessBytes, totals.bytes)}) in ${totals.overCap} of ${totals.results} results; ${totals.overCapErrors} of those failed.`,
		"",
		`Stored bytes are not what later requests carry. Observation Pack, on by default, sends a successful text result above ${packKiB} KiB in full for ${PACK_FULL_SENDS} requests and then swaps in a placeholder; it does that for ${totals.overCapPacked} of the ${totals.overCap} over-cap results. Weighted by the later requests that carry each result, the share above ${capKiB} KiB is ${share(totals.carriedExcessBytes, totals.carriedBytes)} as stored and ${share(totals.carriedExcessBytesAfterPack, totals.carriedBytesAfterPack)} once that swap is applied. The second figure is the most a source cap could still remove.`,
		"",
		"Both weighted shares count every assistant message below a result up to the next compaction. They assume Observation Pack ran with its defaults, which a session does not record, and they ignore the recent tail a compaction keeps and the pointers Compaction Offload swaps in. They are bytes, not provider tokens or cost: read them as which tool to look at first, not as a saving.",
		"",
		`| Tool | Results | Result bytes | Over ${capKiB} KiB | Failed | Replaced by Observation Pack | Share of weighted bytes above the cap, as stored | After Observation Pack |`,
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		...metrics.tools.filter((row) => row.results > 0).slice(0, 15).map((row) => `| ${row.tool} | ${row.results} | ${row.bytes} | ${row.overCap} | ${row.overCapErrors} | ${row.overCapPacked} | ${share(row.carriedExcessBytes, totals.carriedExcessBytes)} | ${share(row.carriedExcessBytesAfterPack, totals.carriedExcessBytesAfterPack)} |`),
		"",
	];
}
