/**
 * Behavioural lock for the north-star detectors.
 *
 * `detectorFingerprint` (metric-version.ts) hashes the tunables — regex sources, thresholds,
 * counts. It cannot see a change in how they are used, which is what the 2026-12-04 and 2026-12-08
 * definition changes actually were. This file runs the fictional corpus under
 * `fixtures/north-star-corpus/` through the real counting pipeline and locks the outcome, so a
 * detector change that keeps every constant still fails until the metric version is bumped.
 *
 * Each block below states the rule from docs/agent/loop-harvest.md and asserts what the detectors
 * do. Where the two disagree the assertion carries the current behaviour and says so: the lock
 * records what the code does, and a fix on either side has to raise the version too.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectorBehaviorFingerprint, detectorBehaviorRecord, northStarCorpusRun, type CorpusSession } from "../src/loop/detector-behavior.ts";
import { NORTH_STAR_BEHAVIOR_FINGERPRINT } from "../src/loop/metric-version.ts";

const corpusDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "north-star-corpus");
const corpus: CorpusSession[] = readdirSync(corpusDir)
	.filter((name) => name.endsWith(".json"))
	.sort()
	.flatMap((name) => (JSON.parse(readFileSync(join(corpusDir, name), "utf8")) as { sessions: CorpusSession[] }).sessions);

const run = northStarCorpusRun(corpus);
const record = detectorBehaviorRecord(run);

function sessionOf(sessionId: string) {
	const found = record.sessions.find((session) => session.sessionId === sessionId);
	if (!found) throw new Error(`corpus has no session ${sessionId}`);
	return found;
}

/** `kind:entryId` in the order the detectors produced them, which is what a reviewer compares. */
function eventsOf(sessionId: string): string[] {
	return record.events.filter((event) => event.sessionId === sessionId).map((event) => `${event.kind}:${event.entryId}`);
}

function detailOf(sessionId: string, entryId: string): Record<string, string | number | boolean> {
	const found = record.events.find((event) => event.sessionId === sessionId && event.entryId === entryId);
	if (!found) throw new Error(`corpus has no event ${sessionId}:${entryId}`);
	return found.detail;
}

describe("detector behaviour lock", () => {
	it("pins the behaviour over the corpus", () => {
		// If this fails a detector changed behaviour. Add a METRIC_VERSION_HISTORY entry, bump
		// NORTH_STAR_METRIC_VERSION and pin the new NORTH_STAR_BEHAVIOR_FINGERPRINT — in that order,
		// because a number produced by the new detectors is not comparable with the old ones.
		expect(detectorBehaviorFingerprint(run), "north-star detectors moved: add a METRIC_VERSION_HISTORY entry, bump NORTH_STAR_METRIC_VERSION and pin the new NORTH_STAR_BEHAVIOR_FINGERPRINT").toBe(NORTH_STAR_BEHAVIOR_FINGERPRINT);
	});

	it("records only stable facts: no timestamp, path or session file", () => {
		const serialized = JSON.stringify(record);
		expect(serialized).not.toMatch(/\.jsonl/u);
		expect(serialized).not.toMatch(/\d{4}-\d{2}-\d{2}T/u);
		expect(serialized).not.toMatch(/\/work\//u);
	});
});

describe("user_correction", () => {
	it("counts a Chinese correction after a finished reply", () => {
		expect(eventsOf("corpus-turns-correction-zh")).toEqual(["user_correction:c1-u2"]);
		expect(sessionOf("corpus-turns-correction-zh").interventions).toBe(1);
	});

	it("counts an English correction after a finished reply", () => {
		expect(eventsOf("corpus-turns-correction-en")).toEqual(["user_correction:c2-u2"]);
		expect(sessionOf("corpus-turns-correction-en").v2).toBe(1);
	});
});

describe("bare_continue", () => {
	it("counts a bare 继续 / continue after a normal stop, and in v2", () => {
		expect(eventsOf("corpus-turns-bare-continue")).toEqual(["bare_continue:c3-u2", "bare_continue:c3-u3"]);
		expect(sessionOf("corpus-turns-bare-continue").interventions).toBe(2);
		expect(sessionOf("corpus-turns-bare-continue").v2).toBe(2);
	});
});

describe("one turn, several signals", () => {
	it("records both signals but adds the turn once", () => {
		expect(eventsOf("corpus-turns-one-turn-two-signals")).toEqual(["user_correction:c4-u2", "user_repeat:c4-u2"]);
		expect(sessionOf("corpus-turns-one-turn-two-signals").interventions).toBe(1);
		expect(sessionOf("corpus-turns-one-turn-two-signals").v2).toBe(1);
	});
});

describe("stripped templates", () => {
	it("counts a /skill template and a goal contract as user turns while ignoring their text", () => {
		// Both messages are user entries, so both are turns; the template body says 继续 and 不是让你,
		// which must not become a bare continue or a correction.
		expect(sessionOf("corpus-turns-stripped-templates").turns).toBe(3);
		expect(eventsOf("corpus-turns-stripped-templates")).toEqual(["bare_continue:c5-u3"]);
	});
});

describe("user_repeat", () => {
	it("drops a periodic re-send answered correctly every time", () => {
		const routine = detailOf("corpus-repeats-routine", "r1-u2");
		expect(routine.routine).toBe(true);
		expect(eventsOf("corpus-repeats-routine")).toEqual(["user_repeat:r1-u2", "user_repeat:r1-u3"]);
		expect(sessionOf("corpus-repeats-routine").interventions).toBe(0);
	});

	it("keeps a one-off repeat: the routine rule needs three occurrences", () => {
		expect(eventsOf("corpus-repeats-one-off")).toEqual(["user_repeat:r2-u2"]);
		expect(detailOf("corpus-repeats-one-off", "r2-u2").routine).toBeUndefined();
		expect(sessionOf("corpus-repeats-one-off").v2).toBe(1);
	});

	it("never counts a resend after a failed answer as a repeat", () => {
		expect(eventsOf("corpus-repeats-after-failure")).toEqual(["provider_error:r5-a1"]);
	});

	it("collapses a dispatcher template that differs only by its commit id", () => {
		// 2026-12-08: the key substitutes the id, so four dispatches are one instruction and routine.
		expect(eventsOf("corpus-repeats-template-ids")).toEqual(["user_repeat:r3-u3", "user_repeat:r3-u4"]);
		expect(detailOf("corpus-repeats-template-ids", "r3-u3").routine).toBe(true);
		expect(sessionOf("corpus-repeats-template-ids").interventions).toBe(0);
	});

	it("does not compare a message that carries only attachment paths", () => {
		// 2026-12-04: two different pastes share every character but the file name.
		expect(eventsOf("corpus-repeats-attachment-paths")).toEqual([]);
		expect(sessionOf("corpus-repeats-attachment-paths").interventions).toBe(0);
	});
});

describe("forked sessions", () => {
	it("counts a copied user turn once", () => {
		expect(sessionOf("corpus-fork-parent").turns).toBe(2);
		expect(sessionOf("corpus-fork-child").turns).toBe(1);
		expect(eventsOf("corpus-fork-parent")).toEqual(["user_repeat:f-u2"]);
		expect(eventsOf("corpus-fork-child")).toEqual([]);
	});

	it("locks the current, documented-otherwise behaviour of the copied repeat key", () => {
		// loop-harvest.md: a conversation forked into two files has its turns and events counted once.
		// The copy is not walked as a new turn, but `userTextCounts` still adds its text, so the two
		// occurrences reach the three-occurrence floor and the parent's repeat is marked routine.
		// Current behaviour: interventions 0. Recorded here, not fixed: either side changing needs a
		// metric version bump.
		expect(sessionOf("corpus-fork-parent").interventions).toBe(0);
		expect(detailOf("corpus-fork-parent", "f-u2").routine).toBe(true);
	});
});

describe("user_interrupt", () => {
	it("splits the three triage classes and counts v1 versus v2", () => {
		const session = sessionOf("corpus-interrupts-triage");
		expect(eventsOf("corpus-interrupts-triage")).toEqual([
			"user_interrupt:i1-a1", "user_interrupt:i1-a3", "user_interrupt:i1-a5", "user_interrupt:i1-a7",
			"user_interrupt:i1-a9", "user_interrupt:i1-a10", "user_interrupt:i1-a11", "user_correction:i1-u13",
		]);
		expect(session.interruptTriage).toEqual({ "self-retract": 1, quality: 3, other: 3 });
		expect(session.interventions).toBe(8);
		expect(session.v2).toBe(4);
	});

	it("classifies by activity, by the two-second floor and by the ten-second wait", () => {
		expect(detailOf("corpus-interrupts-triage", "i1-a1")).toMatchObject({ triage: "self-retract", activity: "waiting-first-byte", elapsedMs: 800 });
		expect(detailOf("corpus-interrupts-triage", "i1-a3")).toMatchObject({ triage: "other", elapsedMs: 5000 });
		// 2000 ms is not under two seconds, so it is not a self-retract.
		expect(detailOf("corpus-interrupts-triage", "i1-a10")).toMatchObject({ triage: "other", elapsedMs: 2000 });
		expect(detailOf("corpus-interrupts-triage", "i1-a5")).toMatchObject({ triage: "quality", elapsedMs: 12000 });
		expect(detailOf("corpus-interrupts-triage", "i1-a7")).toMatchObject({ triage: "quality", activity: "streaming-text" });
		expect(detailOf("corpus-interrupts-triage", "i1-a9")).toMatchObject({ triage: "quality", activity: "tool-executing" });
	});

	it("counts an interrupt and the correction that follows it separately", () => {
		const session = sessionOf("corpus-interrupts-triage");
		expect(session.interventions).toBe(session.interruptTriage.quality + session.interruptTriage.other + session.interruptTriage["self-retract"] + 1);
		expect(detailOf("corpus-interrupts-triage", "i1-a11")).toMatchObject({ cause: "human", nextUser: "correction" });
	});
});

describe("user_interrupt causes", () => {
	it("excludes the injected and the compaction causes, and keeps the rest", () => {
		expect(eventsOf("corpus-interrupts-excluded")).toEqual(["user_interrupt:i2-a1", "user_interrupt:i2-a2", "user_interrupt:i2-a3", "user_interrupt:i2-a4"]);
		expect(detailOf("corpus-interrupts-excluded", "i2-a1").cause).toBe("injected");
		expect(detailOf("corpus-interrupts-excluded", "i2-a2").cause).toBe("compaction");
		expect(sessionOf("corpus-interrupts-excluded").interruptExcluded).toBe(2);
		expect(sessionOf("corpus-interrupts-excluded").interventions).toBe(2);
		expect(sessionOf("corpus-interrupts-excluded").v2).toBe(0);
	});

	it("locks the current, documented-otherwise behaviour of a system-message cause", () => {
		// loop-harvest.md says injected, compaction and system are all excluded from the intervention
		// count. The detector excludes the first two only, so the system one counts (v1 2, not 1).
		expect(detailOf("corpus-interrupts-excluded", "i2-a3").cause).toBe("system");
		expect(detailOf("corpus-interrupts-excluded", "i2-a4").cause).toBe("no-following-turn");
		expect(sessionOf("corpus-interrupts-excluded").interventions).toBe(2);
	});
});

describe("failure detectors", () => {
	it("counts the second identical tool error, and only after a success resets the streak", () => {
		expect(eventsOf("corpus-failures-tool-streak")).toEqual(["tool_error_streak:g1-r2", "tool_error_streak:g1-r5"]);
		expect(detailOf("corpus-failures-tool-streak", "g1-r2").category).toBe("command-failed");
		expect(detailOf("corpus-failures-tool-streak", "g1-r5").category).toBe("timeout");
		expect(sessionOf("corpus-failures-tool-streak").failures).toBe(2);
	});

	it("counts an edit after a failed write, but not after a fused [then_run:failed]", () => {
		expect(eventsOf("corpus-failures-edit-retry")).toEqual(["edit_retry_without_read:g2-c2"]);
		expect(detailOf("corpus-failures-edit-retry", "g2-c2").tool).toBe("edit");
	});

	it("splits a recovered provider error from a user-visible one", () => {
		expect(eventsOf("corpus-failures-provider")).toEqual(["provider_error:g3-a1", "provider_error:g3-a4", "length_stop:g3-a8"]);
		expect(detailOf("corpus-failures-provider", "g3-a1")).toMatchObject({ category: "connect", attempts: 2, recovered: true });
		expect(detailOf("corpus-failures-provider", "g3-a4")).toMatchObject({ category: "429", attempts: 3, recovered: false });
		expect(sessionOf("corpus-failures-provider").failures).toBe(3);
	});

	it("counts a goal pause only for a non-benign reason and a compaction only when the span failed", () => {
		expect(eventsOf("corpus-failures-goal")).toEqual(["goal_pause:g4-g1", "compaction_failed:trace:g4-span-1"]);
		expect(detailOf("corpus-failures-goal", "g4-g1").reason).toBe("budget_limit");
		expect(sessionOf("corpus-failures-goal").failures).toBe(2);
	});
});

describe("weekly counting", () => {
	it("reports v1 and v2 per week over the corpus", () => {
		expect(record.weeks).toEqual([
			{ week: "2026-W45", turns: 36, v1: 17, v2: 11 },
			{ week: "2026-W46", turns: 15, v1: 0, v2: 0 },
		]);
	});
});