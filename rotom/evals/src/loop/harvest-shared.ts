/**
 * Harvest-wide state: what one walk over the window has to share with the next. Forks copy their
 * parent's entries, so a conversation continued in a second session file must not count its user
 * turns or incidents twice, and the routine-repeat rule needs every session's text counts before it
 * can decide. Keeping it here breaks the type cycle harvest.ts <-> harvest-repeat.ts.
 */
import type { Incident } from "./harvest.ts";

/** One held repeat: the incident, what the person said, and how the answer before it ended. */
export type RepeatCandidate = { incident: Incident; key: string; priorAnswerCompleted: boolean };

export type HarvestShared = {
	incidentKeys: Set<string>;
	userEntries: Set<string>;
	turnModels: Map<string, string>;
	/** Every user message in the window, keyed by text with variable ids collapsed; see harvest-repeat.ts. */
	userTextCounts: Map<string, number>;
	/** Repeats held until the walk ends, when the cross-session counts are final. */
	repeatCandidates: RepeatCandidate[];
	/** Set only when the harvest classifies corrections with a model: every turn after a finished reply. */
	turnCandidates?: TurnCandidate[];
};

/** A user message right after a finished reply, as the correction classifier sees it. Local only. */
export type TurnCandidate = { sessionId: string; entryId: string; timestamp: string; user: string; assistant: string; keyword: boolean; model: string };

export function createHarvestShared(): HarvestShared {
	return { incidentKeys: new Set<string>(), userEntries: new Set<string>(), turnModels: new Map<string, string>(), userTextCounts: new Map<string, number>(), repeatCandidates: [] };
}