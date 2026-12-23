import type { SessionEntry } from "../session-manager.ts";

/** Hard budget for a compaction checkpoint body; keeps repeated compactions from snowballing. */
export const MAX_COMPACTION_SUMMARY_TOKENS = 4000;
export const MAX_COMPACTION_SUMMARY_CHARS = MAX_COMPACTION_SUMMARY_TOKENS * 4;
export const MIN_SUMMARY_BODY_CHARS = 600;

function truncateChars(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
	return `${text.slice(0, maxChars - 1)}…`;
}

function extractMarkdownSection(text: string | undefined, heading: string): string | undefined {
	if (!text) return undefined;
	const match = text.match(new RegExp(`^##[ \\t]+${heading}[ \\t]*$([\\s\\S]*?)(?=^##[ \\t]|(?![\\s\\S]))`, "mi"));
	const body = match?.[1]?.trim();
	return body ? body : undefined;
}

function condenseSection(text: string | undefined, maxLines: number, maxChars: number): string | undefined {
	if (!text) return undefined;
	const lines = text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, maxLines);
	if (lines.length === 0) return undefined;
	return truncateChars(lines.join(" "), maxChars);
}

export function hasContractAnchors(summary: string): boolean {
	return /^##[ \t]+Contract Anchors[ \t]*$/mu.test(summary);
}

/** Deterministic fallback when the model omits the requested Contract Anchors section. */
export function buildContractAnchors(summary: string, previousSummary: string | undefined, modifiedFiles: string[]): string {
	const goal =
		condenseSection(extractMarkdownSection(summary, "Goal"), 2, 240) ??
		condenseSection(extractMarkdownSection(previousSummary, "Goal"), 2, 240) ??
		"Continue the current task described above.";
	const constraints =
		condenseSection(extractMarkdownSection(summary, "Constraints & Preferences"), 3, 240) ??
		condenseSection(extractMarkdownSection(previousSummary, "Constraints & Preferences"), 3, 240) ??
		"See Constraints & Preferences above.";
	const nextAction =
		condenseSection(extractMarkdownSection(summary, "Next Steps"), 2, 220) ??
		condenseSection(extractMarkdownSection(summary, "Current Work"), 2, 220) ??
		condenseSection(extractMarkdownSection(previousSummary, "Next Steps"), 2, 220) ??
		"See Progress, Blocked, and Next Steps above.";
	const modified =
		modifiedFiles.length > 0
			? `${modifiedFiles.slice(0, 20).join(", ")}${modifiedFiles.length > 20 ? ` (+${modifiedFiles.length - 20} more)` : ""}`
			: "none";
	return [
		"## Contract Anchors",
		`- Goal: ${goal}`,
		`- Active Constraints: ${constraints}`,
		`- Modified Files: ${modified}`,
		`- Current Blocker / Next Action: ${nextAction}`,
	].join("\n");
}

function capSummaryHeadTail(text: string, maxChars: number): string {
	const buildMarker = (trimmed: number) =>
		`\n\n[... ${trimmed} characters of older narrative trimmed to keep checkpoint bounded ...]\n\n`;
	let markerFull = buildMarker(0);
	let remaining = Math.max(0, maxChars - markerFull.length);
	markerFull = buildMarker(Math.max(0, text.length - remaining));
	remaining = Math.max(0, maxChars - markerFull.length);
	const trimmed = Math.max(0, text.length - remaining);
	markerFull = buildMarker(trimmed);
	const marker = markerFull.length < maxChars ? markerFull : "\n…\n";
	remaining = Math.max(0, maxChars - marker.length);
	const headLength = Math.floor(remaining * 0.45);
	const tailLength = remaining - headLength;
	return `${text.slice(0, headLength)}${marker}${tailLength > 0 ? text.slice(text.length - tailLength) : ""}`;
}

/**
 * Bound a compaction summary body while keeping its leading Goal/Constraints
 * and trailing Next Steps/Critical Context sections. Middle historical
 * narrative is dropped instead of letting the summary grow every compaction.
 */
export function capCompactionSummary(text: string, maxChars = MAX_COMPACTION_SUMMARY_CHARS): string {
	if (text.length <= maxChars) return text;
	const sections = text.split(/(?=^## )/m).filter((section) => section.length > 0);
	if (sections.length > 2) {
		const placeholder = (omitted: number) =>
			`\n\n[... ${omitted} characters of older narrative omitted to keep checkpoint bounded ...]\n\n`;
		const budget = Math.max(0, maxChars - placeholder(text.length).length);
		const headBudget = Math.floor(budget * 0.45);
		const tailBudget = budget - headBudget;
		const headSections: string[] = [];
		let headChars = 0;
		let headCount = 0;
		for (; headCount < sections.length - 1; headCount++) {
			const section = sections[headCount]!;
			if (headChars + section.length > headBudget && headSections.length > 0) break;
			headSections.push(section);
			headChars += section.length;
		}
		const tailSections: string[] = [];
		let tailChars = 0;
		let tailStart = sections.length;
		for (; tailStart > headCount; tailStart--) {
			const section = sections[tailStart - 1]!;
			if (tailChars + section.length > tailBudget && tailSections.length > 0) break;
			tailSections.unshift(section);
			tailChars += section.length;
		}
		const head = headSections.join("");
		const tail = tailSections.join("");
		if (head && tail && headCount < tailStart) {
			const omitted = sections.slice(headCount, tailStart).join("").length;
			const result = `${head}${placeholder(omitted)}${tail}`;
			if (result.length <= maxChars) return result;
		}
	}
	return capSummaryHeadTail(text, maxChars);
}

export function compactionHistory(pathEntries: SessionEntry[]): { count: number; intervals: number[] } {
	let turns = 0;
	let prior = 0;
	const intervals: number[] = [];
	for (const entry of pathEntries) {
		if (entry.type === "compaction") {
			prior++;
			intervals.push(turns);
			turns = 0;
			continue;
		}
		if (entry.type === "message" && entry.message.role === "user") turns++;
	}
	intervals.push(turns);
	return { count: prior + 1, intervals };
}

function compactionIntervalCollapsed(count: number, intervals: readonly number[]): boolean {
	// Small-turn intervals (autonomous Goal sessions or single-prompt long runs) and the
	// second compaction are too early to infer a real collapse.
	if (count < 3 || intervals.length < 2) return false;
	const latest = intervals[intervals.length - 1]!;
	const previous = intervals[intervals.length - 2]!;
	return previous >= 3 && latest <= previous * 0.7;
}

export function buildHandoffAdvisory(count: number, intervals: readonly number[]): string | undefined {
	const collapsed = compactionIntervalCollapsed(count, intervals);
	if (count < 5 && !collapsed) return undefined;
	const lines = ["## Session Handoff Advisory"];
	lines.push(`- Compactions in this session: ${count}${count >= 5 ? " (at least 5)" : ""}.`);
	if (collapsed && intervals.length >= 2) {
		lines.push(
			`- Compaction interval shrank from ${intervals[intervals.length - 2]} to ${intervals[intervals.length - 1]} turns (>30%).`,
		);
	}
	lines.push(
		"- Recommendation: finish the current unit of work, use this checkpoint as the handoff, and continue in a fresh session to avoid compounding context loss.",
	);
	return lines.join("\n");
}
