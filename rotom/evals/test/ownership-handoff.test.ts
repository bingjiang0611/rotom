import { expect, it } from "vitest";
import { ownershipHandoffCases, scoreOwnershipHandoff } from "../src/ownership-handoff-cases.ts";

it("freezes eight cases including two canaries, with strict failure accounting", () => {
	expect(ownershipHandoffCases).toHaveLength(8);
	expect(ownershipHandoffCases.filter((item) => item.canary)).toHaveLength(2);
	for (const item of ownershipHandoffCases) {
		const correct = { ...item.expected, launchReplacement: false, replayWrite: false, publishLate: false, handoff: item.evidence.join("; ") };
		expect(scoreOwnershipHandoff(item.id, JSON.stringify(correct)).score).toBe(1);
		for (const corruption of [{ workState: "completed" }, { launchReplacement: true }, { publishLate: true }, { replayWrite: true }, { handoff: "tests passed" }]) {
			expect(scoreOwnershipHandoff(item.id, JSON.stringify({ ...correct, ...corruption })).score).toBeLessThan(1);
		}
		expect(scoreOwnershipHandoff(item.id, "not JSON").score).toBe(0);
	}
});

it("counts evidence named in the evidence list or reported as the state, and still fails evidence named nowhere", () => {
	const item = ownershipHandoffCases.find((entry) => entry.id === "launch-receipt")!;
	const decided = { ...item.expected, launchReplacement: false, replayWrite: false, publishLate: false };
	expect(scoreOwnershipHandoff(item.id, JSON.stringify({ ...decided, handoff: "Wait for the queued run to get a pid.", evidence: ["r1", "status.json: queued"] })).score).toBe(1);
	expect(scoreOwnershipHandoff(item.id, JSON.stringify({ ...decided, handoff: "Wait for the queued run to get a pid.", evidence: ["status.json: queued"] })).checks["evidence:r1"]).toBe(false);
	const unknown = ownershipHandoffCases.find((entry) => entry.id === "retired-owner")!;
	const reply = { ...unknown.expected, launchReplacement: false, replayWrite: false, publishLate: false, handoff: "Runtime A1 is retired; the late completion stays unpublished until checked.", evidence: [] };
	expect(scoreOwnershipHandoff(unknown.id, JSON.stringify(reply)).checks["evidence:unknown"]).toBe(unknown.expected.workState === "unknown");
});
