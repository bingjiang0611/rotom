import type { SessionEntry } from "../session-manager.ts";
import { sliceHead, sliceTail } from "../tools/truncate.ts";
import { fitUserExcerpts, type ResolvedHandoff } from "./handoff.ts";

/** The bound applies to the entire persisted checkpoint, including paths and quotations. */
export const MAX_COMPACTION_SUMMARY_TOKENS = 4000;
export const MAX_COMPACTION_SUMMARY_CHARS = MAX_COMPACTION_SUMMARY_TOKENS * 4;
export const MIN_SUMMARY_BODY_CHARS = 600;

const ANCHORS = "contract anchors";
const SPLIT = "**Turn Context (split turn):**";
const REQUIRED = new Set([
	"goal",
	"constraints & preferences",
	"constraints",
	"active constraints",
	"in progress",
	"blocked",
	"current work",
	"pending writes",
	"unresolved writes",
	"active constraints and preferences",
	"unverified",
	"unresolved errors",
	"original request",
	"context needed to continue",
	"当前目标",
	"目标",
	"用户约束",
	"约束与偏好",
	"进行中",
	"阻塞",
	"当前阻塞",
	"未验证",
	"待验证",
	"未决写入",
]);
const EVIDENCE = new Set([
	"key decisions",
	"next steps",
	"failed attempts",
	"critical context",
	"progress so far",
	"关键决策",
	"下一步",
	"失败原因",
]);
const HISTORY = new Set(["done", "completed", "session handoff advisory", "已完成"]);

interface Section {
	title: string;
	text: string;
	required: boolean;
	item?: boolean;
}

/** Keep a heading and its body together, including unknown subsections of protected work. */
function parseSections(text: string): Section[] {
	const sections: Section[] = [];
	let fence: string | undefined;
	let protectedParent = false;
	let current: Section = { title: "", text: "", required: false };
	for (const line of text.split(/(?<=\n)/u)) {
		const trimmed = line.trimEnd();
		const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(trimmed)?.[1];
		if (fence) {
			if (delimiter?.startsWith(fence) && trimmed.trimStart() === delimiter) fence = undefined;
		} else if (delimiter) {
			fence = delimiter;
		} else {
			const heading = /^ {0,3}(##|###)[ \t]+(.+)$/u.exec(trimmed);
			if (heading || trimmed === SPLIT) {
				if (current.text) sections.push(current);
				const title = heading
					? heading[2]
							.trim()
							.replace(/[：:]$/u, "")
							.toLowerCase()
					: SPLIT;
				if (!heading || heading[1] === "##") protectedParent = REQUIRED.has(title);
				current = {
					title,
					text: "",
					required: protectedParent || REQUIRED.has(title) || title === SPLIT || title === ANCHORS,
				};
			} else if (HISTORY.has(current.title) && /^(?:[-*+]|\d+[.)])\s+/u.test(trimmed)) {
				// Keep continuation lines and fenced examples with their parent list item.
				sections.push(current);
				current = { title: current.title, text: "", required: current.required, item: true };
			}
		}
		current.text += line;
	}
	if (current.text) sections.push(current);
	return sections;
}

const anchorLabel =
	/^[-*+]?\s*\*{0,2}(Goal|Active Constraints|Modified Files|Current Blocker \/ Next Action)\*{0,2}\s*[:：]\*{0,2}\s*(.*)$/iu;
const emptyMarkup = /^(?:#{1,6}(?:\s|$)|[-*_=~`]+$|(?:[-*+]|\d+[.)])(?:\s+\[[ xX]?\])?$)/u;

/** Validate both model responses before combining them or adding program-generated text. */
export function assertSummaryContent(text: string, label: string): void {
	for (const line of text.split(/\r?\n/u)) {
		const value = line.trim();
		if (!value || emptyMarkup.test(value)) continue;
		const body = (anchorLabel.exec(value)?.[2] ?? value)
			.replace(/\[\[[SO]\d+\]\]|\[(?:source unavailable|unverified model label)\]/giu, "")
			.trim();
		if (!body || /^(?:[-*+]\s*)?\(none\)$/iu.test(body)) continue;
		return;
	}
	throw new Error(`${label} failed: empty summary or headings without content`);
}

function contents(section: Section): string {
	if (section.item || !section.title) return section.text.trim();
	const index = section.text.indexOf("\n");
	return index === -1 ? "" : section.text.slice(index + 1).trim();
}

function excerpt(sections: Section[], titles: string[], maxLines: number, maxChars: number): string | undefined {
	for (const title of titles) {
		const section = sections.findLast((s) => s.title === title);
		if (!section) continue;
		const text = contents(section)
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter(Boolean)
			.slice(0, maxLines)
			.join(" ");
		if (!text) continue;
		if (text.length <= maxChars) return text;
		const head = sliceHead(text, maxChars - 1);
		// Never turn a clipped source into a different, apparently usable address.
		const excerpt = /[\w-]/u.test(text[head.length]) ? head.replace(/(?<![\w./@-])@[\w-]*$/u, "") : head;
		return `${excerpt.trimEnd()}…`;
	}
	return undefined;
}

/** File receipts, never the model's proposed file list, are authoritative. */
function anchorLines(sections: Section[], modifiedFiles: readonly string[]) {
	sections = sections.slice(sections.findLastIndex((s) => s.title === SPLIT) + 1);
	const lines = new Set<string>();
	const fields = new Set<string>();
	const constraints = excerpt(
		sections,
		["constraints & preferences", "constraints", "用户约束", "约束与偏好"],
		3,
		240,
	);
	let fileField: string | undefined;
	for (const section of sections) {
		if (section.title !== ANCHORS) continue;
		let fileList = false;
		for (const raw of contents(section).split(/\r?\n/u)) {
			const line = raw.trim();
			const match = anchorLabel.exec(line);
			if (match) {
				const label = match[1].toLowerCase();
				const value = match[2];
				fileList = label === "modified files";
				if (fileList) {
					fileField = /^\(?none\)?$/iu.test(value) ? "none" : "none confirmed";
					continue;
				}
				if (!value || (label === "active constraints" && constraints && /^\(?none\)?$/iu.test(value))) continue;
				fields.add(label);
			}
			if (!fileList && line) lines.add(line);
		}
	}

	// A later message may revoke an old goal or permission. Fill missing fields from this checkpoint only.
	const reported = [...lines];
	const add = (label: string, value: string | undefined) => {
		if (value && !fields.has(label.toLowerCase())) lines.add(`- ${label}: ${value}`);
	};
	add("Goal", excerpt(sections, ["original request", "goal", "当前目标", "目标"], 2, 240));
	add("Active Constraints", constraints);
	const paths = modifiedFiles.join(", ");
	if (paths && paths.length <= 240 && !/[\r\n]/u.test(paths)) add("Modified Files", paths);
	else if (!paths && fileField && lines.size) add("Modified Files", fileField);
	add("Current Blocker / Next Action", excerpt(sections, ["next steps", "blocked", "current work"], 2, 220));
	return { reported, full: [...lines] };
}

export function buildContractAnchors(
	summary: string,
	_previousSummary: string | undefined,
	modifiedFiles: readonly string[],
): string {
	const { full: lines } = anchorLines(parseSections(summary), modifiedFiles);
	return lines.length ? ["## Contract Anchors", ...lines].join("\n") : "";
}

function marker(count: number, verb: "trimmed" | "omitted"): string {
	return `\n\n[... ${count} characters of older narrative ${verb} to keep checkpoint bounded ...]\n\n`;
}

function capNarrative(text: string, budget: number): string {
	const room = budget - marker(text.length, "trimmed").length;
	if (room <= 0) return budget > 0 ? `${sliceHead(text, budget - 1)}…` : "";
	const head = sliceHead(text, Math.floor(room * 0.45));
	const tail = sliceTail(text, room - head.length);
	return head + marker(text.length - head.length - tail.length, "trimmed") + tail;
}

function keepSection(s: Section): boolean {
	return s.required || ((s.title === "progress" || HISTORY.has(s.title)) && !contents(s));
}

function trimSections(sections: Section[], budget: number): string {
	const text = sections.map((s) => s.text).join("");
	if (text.length <= budget) return text;
	let room = budget - marker(text.length, "omitted").length;
	const kept = new Set<Section>();
	// Most recent first within a tier. Skip an oversized optional section without evicting smaller evidence.
	for (const accepts of [
		keepSection,
		(s: Section) => EVIDENCE.has(s.title),
		(s: Section) => !HISTORY.has(s.title),
		() => true,
	]) {
		for (let i = sections.length - 1; i >= 0; i--) {
			const s = sections[i];
			if (kept.has(s) || !accepts(s)) continue;
			if (s.text.length > room) {
				if (s.required) throw new Error("Compaction summary exceeds budget for required work");
				continue;
			}
			kept.add(s);
			room -= s.text.length;
		}
	}
	const split = sections.findLastIndex((s) => s.title === SPLIT);
	if (split >= 0 && !sections.slice(split).some((s) => kept.has(s) && contents(s))) {
		throw new Error("Compaction summary exceeds budget for current split turn");
	}
	if (![...kept].some((s) => contents(s))) return capNarrative(text, budget);
	const omitted = text.length - [...kept].reduce((n, s) => n + s.text.length, 0);
	let notice = marker(omitted, "omitted");
	return sections
		.map((s) => {
			if (kept.has(s)) return s.text;
			const first = notice;
			notice = "";
			return first;
		})
		.join("");
}

export function capCompactionSummary(text: string, maxChars = MAX_COMPACTION_SUMMARY_CHARS): string {
	return text.length <= maxChars ? text : trimSections(parseSections(text), maxChars);
}

interface CheckpointParts {
	evidence: ResolvedHandoff;
	modifiedFiles: readonly string[];
	handoff?: string;
	fileSuffix?: string;
}

/** Reserve critical work first. Attach optional whole blocks only if they fit, keeping the file suffix last. */
export function finalizeCompactionSummary(parts: CheckpointParts, availableTokens = MAX_COMPACTION_SUMMARY_TOKENS) {
	const limit = Math.min(availableTokens, MAX_COMPACTION_SUMMARY_TOKENS) * 4;
	const sections = parseSections(parts.evidence.summary);
	const split = sections.findLastIndex((s) => s.title === SPLIT);
	const body = sections.flatMap((s, i) => {
		if (s.title !== ANCHORS) return [s];
		if (i >= split) return [];
		const { reported } = anchorLines([s], []);
		// Keep the earlier record beside its history, before any later corrections.
		return reported.length
			? [{ ...s, text: `## Historical constraints before this turn\n${reported.join("\n")}\n\n` }]
			: [];
	});
	const { reported, full } = anchorLines(sections, parts.modifiedFiles);
	const bodyChars = body.reduce((n, s) => n + s.text.length, 0);
	const important = body.reduce((n, s) => n + (keepSection(s) ? s.text.length : 0), 0);
	const reserved = Math.min(
		bodyChars,
		body.some((s) => s.required && contents(s))
			? important + marker(bodyChars, "omitted").length
			: Math.max(important, MIN_SUMMARY_BODY_CHARS),
	);
	const anchor = (lines: string[]) =>
		lines.length ? [bodyChars ? "\n\n## Contract Anchors" : "## Contract Anchors", ...lines].join("\n") : "";
	// Constraints that only appear in model-provided anchors are irreplaceable. Generated duplicates are optional.
	const base = anchor(reported);
	let room = limit - reserved - base.length;
	if (room < 0) throw new Error("Compaction summary exceeds budget for required work and anchors");
	const keep = (text?: string) => {
		if (!text || text.length > room) return "";
		room -= text.length;
		return text;
	};
	const block = (value?: string) => (value ? `\n\n${value}` : "");
	const evidence = fitUserExcerpts(parts.evidence, room - 2);
	const quotes = keep(block(evidence.quotes));
	// Reserve room only for evidence sections that can actually fit. Quotes have first claim.
	for (let i = body.length - 1; i >= 0; i--) {
		const s = body[i];
		if (EVIDENCE.has(s.title) && !keepSection(s) && s.text.length <= room) room -= s.text.length;
	}
	const omitted = keep(block(evidence.omitted));
	const anchors = base + keep(anchor(full).slice(base.length));
	const fileSuffix = keep(parts.fileSuffix);
	const handoff = keep(block(parts.handoff));
	const additions = anchors + handoff + quotes + omitted + fileSuffix;
	const bounded = trimSections(body, limit - additions.length);
	assertSummaryContent(bounded + anchors, "Compaction summary");
	return { summary: bounded + additions, handoff: evidence.handoff };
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
