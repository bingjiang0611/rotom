/**
 * Routine repeats: the same standing instruction sent again and again, answered correctly each
 * time, is not a person having to step in. The count needs every session in the window, so the
 * rule runs after the walk and reports what each session should subtract.
 */
import type { HarvestShared, Incident, SessionSummary } from "./harvest.ts";
import { countsAsIntervention, interventionContributionIgnoringRoutine } from "./harvest-north-star.ts";

const ROUTINE_INCIDENTS = new WeakMap<Map<string, number>, Incident[]>();

/**
 * A repeat is routine rather than an intervention when the same instruction keeps coming back
 * across the window and the answer before it completed normally: a periodic re-send satisfies both
 * and a failed answer does not. Sampling thirteen user_repeat events, the four this excludes were
 * all answered correctly the first time. It stays conservative (three occurrences, a completed
 * answer) so a genuine repeat is not silently dropped from the intervention count.
 *
 * "The same instruction" is counted on `repeatKey`, not on the raw sentence: a watcher that
 * dispatches work by re-sending one template with only a new commit id or build number in it is
 * one instruction, and without collapsing those fragments every dispatch looked like a person
 * asking again. 2026-12-08: the five sessions at the top of that week's queue held 200 of the 248
 * v2 events for exactly this reason, so the key now substitutes those fragments before counting
 * (`repeatKey` in harvest-text.ts) while the 0.8 near-duplicate threshold, the occurrence floor
 * and the completed-answer condition stay as they were.
 */
export const ROUTINE_REPEAT_OCCURRENCES = 3;

/** Counts the repeats the rule excludes, per session, so the session totals can drop them. */
export function markRoutineRepeats(shared: HarvestShared): Map<string, number> {
	const perSession = new Map<string, number>();
	const marked: Incident[] = [];
	for (const candidate of shared.repeatCandidates) {
		if (!candidate.priorAnswerCompleted) continue;
		if ((shared.userTextCounts.get(candidate.key) ?? 0) < ROUTINE_REPEAT_OCCURRENCES) continue;
		candidate.incident.detail.routine = true;
		marked.push(candidate.incident);
		const sessionId = candidate.incident.sessionId;
		perSession.set(sessionId, (perSession.get(sessionId) ?? 0) + 1);
	}
	ROUTINE_INCIDENTS.set(perSession, marked);
	return perSession;
}

function decrement(counts: Record<string, number>, model: string): void {
	const next = (counts[model] ?? 0) - 1;
	if (next > 0) counts[model] = next;
	else delete counts[model];
}

/**
 * A routine repeat looked like an intervention when its session was summarized, because periodicity
 * is only visible once the whole window is walked. Each one adds exactly one to both totals, so
 * subtracting the count restores the summary without re-analyzing the session.
 */
export function applyRoutineRepeats(
	sessions: SessionSummary[],
	routineRepeats: Map<string, number>,
	incidents: readonly Incident[],
): void {
	const bySession = new Map<string, Incident[]>();
	for (const incident of ROUTINE_INCIDENTS.get(routineRepeats) ?? []) {
		const list = bySession.get(incident.sessionId) ?? [];
		list.push(incident);
		bySession.set(incident.sessionId, list);
	}
	// The session summary counted user-side interventions once per entry, so a routine
	// repeat only lowers the totals when no other counted intervention remains on its entry.
	const countedEntries = new Map<string, Set<string>>();
	for (const incident of incidents) {
		if (incident.kind === "user_interrupt" || !countsAsIntervention(incident)) continue;
		const entries = countedEntries.get(incident.sessionId) ?? new Set<string>();
		entries.add(incident.entryId);
		countedEntries.set(incident.sessionId, entries);
	}
	for (const summary of sessions) {
		const entries = countedEntries.get(summary.sessionId) ?? new Set<string>();
		const droppedEntries = new Set<string>();
		for (const incident of bySession.get(summary.sessionId) ?? []) {
			if (!entries.has(incident.entryId)) droppedEntries.add(incident.entryId);
			const model = typeof incident.detail.model === "string" ? incident.detail.model : "unknown";
			const contribution = interventionContributionIgnoringRoutine(incident);
			if (contribution.intervention) decrement(summary.interventionModels, model);
			if (contribution.v2) decrement(summary.v2Models, model);
		}
		if (droppedEntries.size) {
			summary.interventions -= droppedEntries.size;
			summary.northStarV2 -= droppedEntries.size;
		}
	}
}
