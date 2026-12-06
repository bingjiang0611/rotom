/**
 * A case's own version: a hash of everything that decides what the case asks and how it is
 * scored. The product fingerprint leaves `evals/` out on purpose, so without this a sample taken
 * before a case's prompt, fixture or checks changed would pool with samples taken after.
 */
import { createHash } from "node:crypto";
import { continuationCases, type ContinuationCase } from "../continuation-cases.ts";

export function caseVersionOf(item: ContinuationCase): string {
	const material = {
		level: item.level,
		holdout: item.holdout ?? false,
		reply: item.reply ?? null,
		tools: item.tools,
		editable: item.editable,
		commands: item.commands,
		prompts: item.prompts,
		fixture: Object.entries(item.fixture).sort(([left], [right]) => left.localeCompare(right)),
		observe: item.observe,
		compactAfterTurns: item.compactAfterTurns ?? [],
		settings: item.settings ?? null,
		// Functions enter by source: a changed check or between-turn step is a different case.
		afterTurn: item.afterTurn?.toString() ?? null,
		checks: item.checks.toString(),
	};
	return createHash("sha256").update(JSON.stringify(material)).digest("hex").slice(0, 12);
}

/** The version of a continuation case by id; undefined for an id no continuation case has. */
export function caseVersion(caseId: string): string | undefined {
	const item = continuationCases.find((candidate) => candidate.id === caseId);
	return item ? caseVersionOf(item) : undefined;
}
