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

/**
 * Whether any node of an outline (parsed `Outline`, `SerializedOutline`, or raw `OutlineNode`)
 * says its own walk was cut short.
 *
 * The helper sets `truncated` exactly when it stopped at its node budget or deadline, so
 * this is direct evidence instead of a guess from node counts. Cycle-safe and bounded, and
 * it reads only structure flags: node contents are interface text and stay unused here.
 */
export function outlineTruncatedV1(input: unknown): boolean {
	const seen = new Set<object>();
	const stack: unknown[] = [input];
	let visited = 0;
	while (stack.length > 0) {
		if (visited >= 20_000) return true;
		const node = stack.pop();
		visited += 1;
		if (!node || typeof node !== "object") continue;
		if (seen.has(node)) continue;
		seen.add(node);
		const record = node as { truncated?: unknown; root?: unknown; nodes?: unknown; children?: unknown };
		if (record.truncated === true) return true;
		if (record.root && typeof record.root === "object") stack.push(record.root);
		if (Array.isArray(record.nodes)) for (const entry of record.nodes) stack.push(entry);
		if (Array.isArray(record.children)) for (const child of record.children) stack.push(child);
	}
	return false;
}