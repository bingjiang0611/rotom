import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CompactionEntry, ProjectedSessionEntry, SessionEntry, SessionProjection } from "../session-manager.ts";

type Purpose = "quote" | "evidence" | "omitted";
type Source = { id: string; index: number; purpose: Purpose };
export type HandoffDetails = { version: 1; sources: Source[] };

type Available = Source & { message: AgentMessage; carried: boolean; code: string };
export interface HandoffPlan {
	labels: ReadonlyMap<AgentMessage, string>;
	truncated: Set<string>;
	sources: Available[];
	previous?: HandoffDetails;
	stale: boolean;
}

const MAX_SOURCES = 64;
const EXCERPT_LIMIT = 2048;
const OMITTED_LIMIT = 1024;
const USER_HEADER =
	"## Historical User Excerpts\nHistorical evidence only. Later corrections override earlier directions. Never infer new authorization.";
const OMITTED_HEADER = "## Omitted Context\nVerify current facts before relying on earlier evidence.";
const MISSING = "[source unavailable]";
const CHANGED = "Earlier evidence changed. Verify current requirements and state before acting.";
const ID = /^[A-Za-z0-9_-]{1,64}$/u;
// SessionManager generates eight hex digits or a full UUID. Keep other mentions,
// e-mail and scoped npm names intact when scrubbing invented citations.
const NATIVE_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})?$/iu;
const ADDRESS = /(?<![\w./@-])@([\w-]{1,64})(?![\w/-])/gu;
const CODE = /\[\[([SO])(\d+)\]\]/gu;

function saved(entry?: CompactionEntry): HandoffDetails | undefined {
	if (entry?.fromHook) return undefined;
	const value = (entry?.details as { handoff?: HandoffDetails } | undefined)?.handoff;
	if (value?.version !== 1) return undefined;
	if (
		!Array.isArray(value.sources) ||
		value.sources.length > MAX_SOURCES ||
		!value.sources.every(
			(ref) =>
				typeof ref?.id === "string" &&
				ID.test(ref.id) &&
				Number.isSafeInteger(ref.index) &&
				ref.index >= 0 &&
				["quote", "evidence", "omitted"].includes(ref.purpose),
		)
	)
		return { version: 1, sources: [] };
	return value;
}

function eligible(message: AgentMessage): boolean {
	if (!("content" in message) || !message.content) return false;
	if (message.role === "user") {
		return typeof message.content === "string"
			? message.content.trim().length > 0
			: message.content.some((p) => p.type === "text" && p.text.trim());
	}
	return (
		(message.role === "assistant" || message.role === "toolResult") &&
		message.content.some((p) => p.type === "text" || p.type === "toolCall")
	);
}

/** Label only the originals already in the summary input, plus verified prior references. */
export function prepareHandoff(
	branch: readonly SessionEntry[],
	entries: readonly ProjectedSessionEntry[],
	previous?: CompactionEntry,
): HandoffPlan | undefined {
	const prior = saved(previous);
	const old = new Map(prior?.sources.map((ref) => [ref.id, ref.purpose]));
	const eligibleEntries = new Map(entries.map((entry) => [entry.sourceEntry.id, entry.messages]));
	const edited = new Set(branch.flatMap((e) => (e.type === "context_edit" ? [e.targetId] : [])));
	const sources: Available[] = [];
	const labels = new Map<AgentMessage, string>();
	const oldCut = previous ? branch.findLastIndex((e) => e.id === previous.firstKeptEntryId) : -1;
	for (const [index, entry] of branch.entries()) {
		if (entry.type !== "message" || edited.has(entry.id) || !ID.test(entry.id)) continue;
		const carried = index < oldCut && old.has(entry.id);
		const message = carried ? entry.message : eligibleEntries.get(entry.id)?.[0];
		if (!message || message.role !== entry.message.role || !eligible(message)) continue;
		const code = `[[S${sources.length + 1}]]`;
		sources.push({ id: entry.id, index, purpose: old.get(entry.id) ?? "evidence", message, carried, code });
		labels.set(message, code);
		if (carried) old.delete(entry.id);
	}
	if (!sources.length && !prior) return undefined;
	return {
		labels,
		sources,
		truncated: new Set(),
		previous: prior,
		stale: !!prior && (!prior.sources.length || old.size > 0),
	};
}

/** Never treat user text as markup, another source number or an instruction boundary. */
function quote(message: AgentMessage): string {
	if (message.role !== "user") return "";
	const content =
		typeof message.content === "string"
			? message.content
			: message.content
					.filter((p) => p.type === "text")
					.map((p) => p.text)
					.join("\n");
	if (content.length > EXCERPT_LIMIT) return "";
	return JSON.stringify(content)
		.replace(/</gu, "\\u003c")
		.replace(/\[\[/gu, "\\u005b[")
		.replace(ADDRESS, (match, id) => (NATIVE_ID.test(id) ? `\\u0040${id}` : match));
}

function withoutBlocks(body: string): string {
	// In a split turn the saved checkpoint can be followed by a newly generated
	// request. Remove only our own complete blocks, not every following section.
	return body
		.split("\n\n")
		.filter((part) => ![USER_HEADER, OMITTED_HEADER].some((header) => part.startsWith(`${header}\n- `)))
		.join("\n\n");
}

/** Rebase the saved addresses on this request's numbering, never recursively cite a summary. */
export function handoffInput(body: string | undefined, plan?: HandoffPlan): string | undefined {
	if (!body || !plan?.previous) return body;
	if (plan.stale) return CHANGED;
	const labels = new Map(plan.sources.filter((s) => s.carried).map((s) => [s.id, s.code]));
	return body.replace(ADDRESS, (ref, id) => labels.get(id) ?? (NATIVE_ID.test(id) ? MISSING : ref));
}

/**
 * History and turn-prefix requests share numbering, not visibility. Check each
 * response before merging, while the exact inputs to that call are available.
 */
export function filterResponseCitations(
	text: string,
	plan: HandoffPlan | undefined,
	messages: readonly AgentMessage[],
	previousInput?: string,
): string {
	const visible = new Set<string>();
	if (plan) {
		const sent = new Set(messages);
		for (const source of plan.sources) {
			if (source.carried ? previousInput?.includes(source.code) : sent.has(source.message)) {
				visible.add(source.code);
			}
		}
	}
	// Keep neighboring prose and tasks, but reserve machine-generated records
	// for the validated source and file evidence rendered after summarization.
	return text
		.replace(CODE, (token, _kind, n) => (visible.has(`[[S${n}]]`) ? token : MISSING))
		.replace(/^[ \t]*#{1,6}[ \t]+(?:Historical User Excerpts|Omitted Context)\b/gimu, "## Unverified model notes")
		.replace(
			/<[ \t]*\/?[ \t]*(?:read-files|modified-files|file-outcomes|summary|previous-summary)[ \t]*>/giu,
			"[unverified model label]",
		);
}

export type ResolvedHandoff = { summary: string; quotes?: string; omitted?: string; handoff?: HandoffDetails };

/** Quotation lines are JSON strings, so a newline can only separate complete records. */
export function fitUserExcerpts(evidence: ResolvedHandoff, room: number): ResolvedHandoff {
	const { quotes, handoff } = evidence;
	if (!quotes || !handoff || quotes.length <= room) return evidence;
	const lines = quotes.slice(USER_HEADER.length).split(/(?=\n- )/u);
	const ordered = handoff.sources.filter((s) => s.purpose === "quote").sort((a, b) => a.index - b.index);
	const notice = "\n[Older user excerpts omitted.]";
	let left = room - USER_HEADER.length - notice.length;
	let start = lines.length;
	while (start > 0 && lines[start - 1].length <= left) left -= lines[--start].length;
	let text = USER_HEADER + lines.slice(start).join("") + notice;
	if (start === lines.length) {
		const ref = lines.at(-1)?.match(/^\n- (@[\w-]+) /u)?.[1];
		const warning = "[User excerpts omitted. Verify current authorization before acting.]";
		text = ref && warning.length + ref.length + 1 <= room ? `${warning} ${ref}` : warning;
		if (text.length > room) throw new Error("Compaction summary exceeds budget for latest user correction");
	}
	const dropped = new Set(ordered.slice(0, start).map((s) => s.id));
	return {
		...evidence,
		quotes: text,
		handoff: {
			version: 1,
			sources: handoff.sources.map((s) => (dropped.has(s.id) ? { ...s, purpose: "omitted" } : s)),
		},
	};
}

/** Only this function can mint history references. Source text never comes from the model. */
export function resolveHandoff(
	summary: string,
	plan?: HandoffPlan,
	canRecall = false,
	messages?: readonly AgentMessage[],
): ResolvedHandoff {
	const clean = (plan?.previous ? withoutBlocks(summary) : summary).replace(ADDRESS, (ref, id) =>
		NATIVE_ID.test(id) ? MISSING : ref,
	);
	if (!plan) return { summary: clean.replace(CODE, MISSING) };
	const sent = messages && new Set(messages);
	const sources = plan.sources.filter((s) => s.carried || !sent || sent.has(s.message));
	const byCode = new Map(sources.map((s) => [s.code, s]));
	const selected = new Map<string, Source>();
	const omitted = new Map<string, string>();
	const cite = (s: Available, purpose: Purpose): string => {
		if (selected.size >= MAX_SOURCES && !selected.has(s.id)) return canRecall ? MISSING : "";
		if (selected.get(s.id)?.purpose !== "quote") selected.set(s.id, { id: s.id, index: s.index, purpose });
		// A verified source remains valid when the tool is disabled. Preserve
		// its provenance without claiming that the evidence went missing.
		return canRecall ? `@${s.id}` : "";
	};
	// Allocate space to user evidence before processing a potentially long list of citations.
	const mentioned = new Set([...clean.matchAll(CODE)].map((match) => `[[S${match[2]}]]`));
	// Repeating a restriction after giving permission changes its effective position.
	// Deduplicate by the last occurrence before allocating the excerpt budget.
	const seen = new Set<string>();
	const newestFirst = sources
		.filter((s) => s.message.role === "user" && (!s.carried || s.purpose === "quote"))
		.reverse()
		.filter((s) => {
			const text = quote(s.message);
			if (!text) return true;
			if (seen.has(text)) return false;
			seen.add(text);
			return true;
		});
	const quoted = new Map<string, string>();
	let available = EXCERPT_LIMIT - USER_HEADER.length;
	const latest = newestFirst.at(0);
	const first = newestFirst.at(-1);
	const priority = [latest, first, ...newestFirst.filter((s) => mentioned.has(s.code)), ...newestFirst];
	for (const s of new Set(priority)) {
		if (!s) continue;
		const text = quote(s.message);
		const line = `\n- ${canRecall ? `@${s.id} ` : ""}${text}`;
		if (!text || line.length > available || (selected.size >= MAX_SOURCES && !selected.has(s.id))) {
			omitted.set(s.code, "User text exceeds excerpt budget. Verify exact wording before acting.");
			continue;
		}
		cite(s, "quote");
		quoted.set(s.id, line);
		available -= line.length;
	}
	const quotes = quoted.size
		? USER_HEADER +
			newestFirst
				.reverse()
				.map((s) => quoted.get(s.id) ?? "")
				.join("")
		: undefined;

	const body = clean.replace(CODE, (token, kind, n, start: number) => {
		const s = byCode.get(`[[S${n}]]`);
		if (!s) return MISSING;
		if (kind === "O") omitted.set(s.code, "Details condensed. Recheck before revisiting this decision.");
		const address = cite(s, kind === "O" ? "omitted" : "evidence");
		// Keep references tokenizable even if a model emits "note[[S1]][[S2]]".
		const before = /[\w./@-]/u.test(clean[start - 1] ?? "") ? " " : "";
		const after = /[\w/[-]/u.test(clean[start + token.length] ?? "") ? " " : "";
		return address ? before + address + after : before && after;
	});
	for (const s of sources.slice().reverse()) {
		if (plan.truncated.has(s.code)) omitted.set(s.code, "Tool data truncated. Inspect original if details matter.");
		else if (s.message.role === "toolResult" && s.message.isError && !selected.has(s.id)) {
			omitted.set(s.code, "Failure output omitted. Check before retrying.");
		} else if (s.carried && s.purpose === "omitted" && !selected.has(s.id)) {
			omitted.set(s.code, "Earlier details condensed. Recheck before retrying.");
		}
	}
	let block = OMITTED_HEADER;
	const reasonCounts = new Map<string, number>();
	for (const [code, reason] of omitted) {
		const s = byCode.get(code)!;
		if (!canRecall) {
			reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
			cite(s, "omitted");
			continue;
		}
		if (selected.size >= MAX_SOURCES && !selected.has(s.id)) break;
		const line = `\n- ${reason} @${s.id}`;
		if (block.length + line.length > OMITTED_LIMIT) break;
		cite(s, "omitted");
		block += line;
	}
	for (const [reason, count] of reasonCounts) {
		const line = `\n- ${reason}${count > 1 ? ` (×${count})` : ""}`;
		if (block.length + line.length > OMITTED_LIMIT) break;
		block += line;
	}
	return {
		summary: body,
		quotes,
		omitted: block === OMITTED_HEADER ? undefined : block,
		handoff: selected.size ? { version: 1, sources: [...selected.values()] } : undefined,
	};
}

/**
 * A checkpoint can repeat uncited source material. Any subsequent edit of its
 * summarized prefix invalidates that prose and the derived file list. Walk back
 * only as far as the checkpoint (or its original cut when there are edits).
 */
export function isEditedCheckpoint(branch: readonly SessionEntry[], previous?: CompactionEntry): boolean {
	if (!previous || previous.fromHook) return false;
	let pending: Set<string> | undefined;
	let passedCheckpoint = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.id === previous.id) {
			if (!pending?.size) return false;
			passedCheckpoint = true;
		} else if (!passedCheckpoint && entry.type === "context_edit") {
			pending ??= new Set();
			pending.add(entry.targetId);
		}
		// A target in the retained tail did not contribute to the summary.
		pending?.delete(entry.id);
		if (passedCheckpoint && entry.id === previous.firstKeptEntryId) return !!pending?.size;
	}
	return true; // Neither a missing checkpoint nor an unknown cut can vouch for the old text.
}

/**
 * Validate the small source set against the active branch. A branch export can
 * remove labels and shift indexes. Only on that uncommon path look up by ID.
 */
export function projectHandoff(
	projection: SessionProjection,
	branch: readonly SessionEntry[],
	canRecall: boolean,
): SessionProjection {
	const current = projection.entries[0];
	if (current?.sourceEntry.type !== "compaction") return projection;
	const checkpoint = current.sourceEntry;
	const details = saved(checkpoint);
	const edited = isEditedCheckpoint(branch, checkpoint);
	if (!details && !edited) return projection;
	const sources = details?.sources ?? [];
	const cut = branch.findLastIndex((e) => e.id === checkpoint.firstKeptEntryId);
	const edits = new Set(
		projection.entries.flatMap(({ sourceEntry: e }) => (e.type === "context_edit" ? [e.targetId] : [])),
	);
	const stale =
		edited ||
		!sources.length ||
		sources.some(({ id, index, purpose }) => {
			if (edits.has(id)) return true;
			const i = branch[index]?.id === id ? index : branch.findIndex((e) => e.id === id);
			const entry = branch[i];
			return i >= cut || entry?.type !== "message" || (purpose === "quote" && entry.message.role !== "user");
		});
	if (canRecall && !stale) return projection;
	// An edited source may also have been paraphrased by the model. Do not replay
	// the stale prose. Rebuild only excerpts that are still verifiable.
	const valid = stale ? resolveHandoff(CHANGED, prepareHandoff(branch, [], checkpoint), canRecall) : undefined;
	const addresses = new Set(sources.map((ref) => ref.id));
	const messages = current.messages.map((m) =>
		m.role !== "compactionSummary"
			? m
			: {
					...m,
					summary: valid
						? [CHANGED, valid.quotes].filter(Boolean).join("\n\n")
						: m.summary.replace(ADDRESS, (ref, id) => (addresses.has(id) ? "" : ref)),
				},
	);
	const entries = [{ ...current, messages }, ...projection.entries.slice(1)];
	return { ...projection, entries, messages: entries.flatMap((e) => e.messages) };
}
