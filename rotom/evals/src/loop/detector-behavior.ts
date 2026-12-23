/**
 * Behavioural lock for the north-star detectors: a fictional session corpus run through the real
 * counting pipeline, normalized to the facts the metric is built from, then hashed.
 *
 * `detectorFingerprint()` in metric-version.ts covers every tunable — regex source, thresholds,
 * counts. It cannot see how those tunables are used: which messages take part in the repeat
 * comparison, whether several signals on one turn count once, how an interrupt is classified,
 * whether a recovered provider error is a user-visible one. This module covers that.
 *
 * The corpus under `test/fixtures/north-star-corpus/` holds one case per documented branch (see
 * docs/agent/loop-harvest.md). A detector change that moves any branch changes the digest, so the
 * pinned `NORTH_STAR_BEHAVIOR_FINGERPRINT` stops matching.
 *
 * Two limits are deliberate:
 * - A branch the corpus does not exercise is invisible here.
 * - Adding or renaming a corpus case changes the digest too: the pin and the corpus are one
 *   contract. The digest answers "did behaviour move for this corpus", not "is it correct".
 *
 * The per-event projection keeps decision facts only — never text, timestamp or path. It does not
 * restate the counting rules: whether an event entered v1 or v2 appears only as the detector's own
 * per-session and per-week totals, so a copy of the rule cannot drift from the one being locked.
 */
import { createHash } from "node:crypto";
import { northStarWeeks, type NorthStarRow } from "./harvest-breakdown.ts";
import { applyRoutineRepeats, markRoutineRepeats } from "./harvest-repeat.ts";
import { isoWeek } from "./harvest-report.ts";
import { analyzeSession, createHarvestShared, type Incident, type IncidentKind, type SessionSummary } from "./harvest.ts";

export const DETECTOR_BEHAVIOR_SCHEMA = "rotom-loop-detector-behavior/v1";

/** One corpus session. `entries` are session entries; a missing `parentId` continues the chain. */
export type CorpusSession = {
	/** Corpus case name; part of the digest, so renaming a case needs a new pin. */
	name: string;
	id: string;
	/** Session start; decides the week the session is counted in. */
	startedAt: string;
	cwd: string;
	entries: readonly Record<string, unknown>[];
	/** Sibling `observability/*.trace.jsonl` records, when the case exercises the trace. */
	trace?: readonly Record<string, unknown>[];
};

export type NorthStarCorpusRun = { sessions: SessionSummary[]; incidents: Incident[]; weeks: NorthStarRow[] };

/** The entry lines `analyzeSession` reads: linear chain unless an entry names its parent. */
export function corpusLinesOf(session: CorpusSession): { lines: string[]; traceLines: string[] } {
	const header = { type: "session", version: 3, id: session.id, timestamp: session.startedAt, cwd: session.cwd };
	let previous: string | null = null;
	const lines = [JSON.stringify(header)];
	for (const entry of session.entries) {
		const id = entry.id;
		if (typeof id !== "string") throw new Error(`corpus session ${session.name}: every entry needs an id`);
		if (typeof entry.timestamp !== "string") throw new Error(`corpus session ${session.name}: entry ${id} needs a timestamp`);
		const parentId = "parentId" in entry ? entry.parentId : previous;
		lines.push(JSON.stringify({ ...entry, parentId }));
		previous = id;
	}
	return { lines, traceLines: (session.trace ?? []).map((record) => JSON.stringify(record)) };
}

/**
 * The counting pipeline the weekly number is made of, in the order harvest() runs it: walk every
 * session against one shared state (forks and the routine-repeat window need it), drop the routine
 * repeats from the totals, then bucket by week. No filesystem, so the mtime window and the
 * skipped-file accounting are out of scope: they decide what is read, not how it is counted.
 */
export function northStarCorpusRun(corpus: readonly CorpusSession[]): NorthStarCorpusRun {
	const shared = createHarvestShared();
	const sessions: SessionSummary[] = [];
	const incidents: Incident[] = [];
	for (const item of corpus) {
		const { lines, traceLines } = corpusLinesOf(item);
		const analyzed = analyzeSession(lines, { sessionFile: `${item.name}.jsonl`, excerpts: false, traceLines, shared });
		if (!analyzed) throw new Error(`corpus session ${item.name} is not a session`);
		sessions.push(analyzed.session);
		incidents.push(...analyzed.incidents);
	}
	applyRoutineRepeats(sessions, markRoutineRepeats(shared), incidents);
	return { sessions, incidents, weeks: northStarWeeks(sessions, (session) => isoWeek(session.startedAt)) };
}

/** The decision facts each kind records that the documented rules read. Nothing else is copied. */
const EVENT_DETAIL: Partial<Record<IncidentKind, readonly string[]>> = {
	user_correction: ["pattern", "patterns"],
	user_repeat: ["routine", "repeatsEntry"],
	user_interrupt: ["cause", "triage", "activity", "nextUser", "elapsedMs"],
	tool_error_streak: ["tool", "category"],
	edit_retry_without_read: ["tool"],
	provider_error: ["category", "categorySource", "attempts", "recovered"],
	goal_pause: ["reason"],
};

function eventDetail(incident: Incident): Record<string, string | number | boolean> {
	const projected: Record<string, string | number | boolean> = {};
	for (const field of EVENT_DETAIL[incident.kind] ?? []) {
		const value = incident.detail[field];
		if (value !== undefined) projected[field] = value;
	}
	return projected;
}

/** Stable, path-free projection of one corpus run: what a person would check by hand. */
export function detectorBehaviorRecord(run: NorthStarCorpusRun) {
	return {
		schema: DETECTOR_BEHAVIOR_SCHEMA,
		sessions: run.sessions.map((session) => ({
			sessionId: session.sessionId,
			turns: session.userTurns,
			interventions: session.interventions,
			v2: session.northStarV2,
			interruptExcluded: session.interruptExcluded,
			interruptTriage: session.interruptTriage,
			failures: session.failures,
			incidentCounts: Object.fromEntries(Object.entries(session.incidentCounts).sort(([left], [right]) => left.localeCompare(right))),
		})),
		events: run.incidents.map((incident) => ({ sessionId: incident.sessionId, kind: incident.kind, entryId: incident.entryId, detail: eventDetail(incident) })),
		weeks: run.weeks.map((row) => ({ week: row.week, turns: row.turns, v1: row.v1, v2: row.v2 })),
	};
}

/** Hash of the normalized record. Any moved branch changes it; a pure rename or move does not. */
export function detectorBehaviorFingerprint(run: NorthStarCorpusRun): string {
	return createHash("sha256").update(JSON.stringify(detectorBehaviorRecord(run))).digest("hex").slice(0, 16);
}