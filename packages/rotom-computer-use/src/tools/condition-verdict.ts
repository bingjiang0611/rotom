/**
 * Whether one observation answers a condition question.
 *
 * The distinction this module exists for: a miss is not an absence. A scan that did not
 * complete (a failed accessibility read, an empty tree from a swallowed error) returns no
 * nodes, and reporting that as "the element is gone" turns a read failure into a false
 * page fact. A hit always answers, because a node that was read really is there.
 */
export type ObservationVerdict = "satisfied" | "unsatisfied" | "unknown";

export function observationVerdictV1(input: { present: boolean; wantsAbsence: boolean; scanComplete: boolean }): ObservationVerdict {
	if (input.present) return input.wantsAbsence ? "unsatisfied" : "satisfied";
	if (!input.scanComplete) return "unknown";
	return input.wantsAbsence ? "satisfied" : "unsatisfied";
}

/**
 * A helper's "gone" answer, reconciled with a confirming observation.
 *
 * The native walk is capped, so a node outside the walk looks removed. When the wider
 * confirming capture still contains the condition, the answer is a contradiction, not an
 * absence, and the caller must report unknown.
 */
export function confirmedGoneV1(input: { goneReported: boolean; stillPresent: boolean }): boolean {
	return input.goneReported && !input.stillPresent;
}