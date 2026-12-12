import { createHash } from "node:crypto";
import { ROUTINE_REPEAT_OCCURRENCES } from "./harvest-repeat.ts";
import { QUALITY_WAIT_MS, SELF_RETRACT_MAX_MS } from "./harvest-signals.ts";
import { ATTACHMENT_PATH, BARE_CONTINUE, CORRECTION_PATTERNS, REPEAT_SIMILARITY_THRESHOLD, REPEAT_VARIABLE } from "./harvest-text.ts";

// The north-star v2 number is produced by a set of detectors, and that definition has changed.
// A number computed by one definition is not comparable with a number computed by another, so
// every weekly output records the definition that produced it and every cross-week comparison
// refuses to mix two definitions (or an unknown one). `UNKNOWN_METRIC_VERSION` is never equal to
// a known version: a record written before this field existed says nothing about its definition.

export const UNKNOWN_METRIC_VERSION = "unknown";

export type MetricVersionDefinition = {
	version: string;
	/** ISO instant the definition took effect; `null` for the original definition. Informational only: never inferred from a record's date. */
	since: string | null;
	/** What changed in the detector, in one sentence. */
	change: string;
};

/** In chronological order. The last entry is what the current detectors implement. */
export const METRIC_VERSION_HISTORY: readonly MetricVersionDefinition[] = [
	{ version: "v2.0", since: null, change: "original north-star v2" },
	{ version: "v2.1", since: "2026-12-04T00:00:00Z", change: "a message carrying only attachment paths no longer counts as a repeat" },
	{ version: "v2.2", since: "2026-12-08T00:00:00Z", change: "routine-repeat key ignores commit ids and build numbers" },
	{ version: "v2.3", since: "2026-12-12T00:00:00Z", change: "a forked session's copied user turns no longer add to the routine-repeat key, so one request counts once" },
];

/** The definition the current detectors implement. Bump this, and add a history entry, whenever a detector changes. */
export const NORTH_STAR_METRIC_VERSION = "v2.3";

/**
 * Fingerprint of every tunable the detectors read. Changing any of them changes this value, so the
 * pinned fingerprint below stops matching and the metric-version test fails until the version is
 * bumped. That is the point: a detector change must come with a new metric version.
 */
export function detectorFingerprint(): string {
	const material = JSON.stringify({
		correctionPatterns: CORRECTION_PATTERNS.map((pattern) => pattern.source),
		bareContinue: [...BARE_CONTINUE].sort(),
		attachmentPath: ATTACHMENT_PATH.source,
		repeatVariable: REPEAT_VARIABLE.source,
		repeatSimilarityThreshold: REPEAT_SIMILARITY_THRESHOLD,
		routineRepeatOccurrences: ROUTINE_REPEAT_OCCURRENCES,
		selfRetractMaxMs: SELF_RETRACT_MAX_MS,
		qualityWaitMs: QUALITY_WAIT_MS,
	});
	return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/** The fingerprint recorded for `NORTH_STAR_METRIC_VERSION`. A mismatch means a detector moved without a version bump. */
export const NORTH_STAR_METRIC_FINGERPRINT = "88db553dc5255d97";

/**
 * Fingerprint of what the detectors do, not only of what they read: the fictional corpus under
 * `test/fixtures/north-star-corpus/` run through the real counting pipeline, normalized and hashed
 * by `detectorBehaviorFingerprint()`. `detectorFingerprint` above sees a changed constant; this one
 * sees a changed condition — which messages take part in the repeat comparison, whether signals on
 * one turn count once, how an interrupt is classified. A mismatch means a detector changed
 * behaviour: add a `METRIC_VERSION_HISTORY` entry, bump `NORTH_STAR_METRIC_VERSION` and pin the new
 * value. A branch the corpus does not exercise stays invisible here, so a detector change also
 * means adding its corpus case.
 */
export const NORTH_STAR_BEHAVIOR_FINGERPRINT = "a73be7aefb190049";

/** A record's metric version, or `unknown` when the field is missing (a record written before the field existed). */
export function metricVersionOf(value: unknown): string {
	return typeof value === "string" && value.trim().length > 0 ? value : UNKNOWN_METRIC_VERSION;
}

export type MetricComparison =
	| { comparable: true; version: string; versions: string[] }
	| { comparable: false; reason: string; versions: string[] };

/**
 * Decide whether a set of weekly records can be compared as one. Same known version compares;
 * a mixture of versions, or any record with an unknown version, refuses and says why.
 */
export function compareMetricVersions(records: readonly { metricVersion?: string }[]): MetricComparison {
	const versions = records.map((record) => metricVersionOf(record.metricVersion));
	if (records.length === 0) return { comparable: true, version: UNKNOWN_METRIC_VERSION, versions };
	const unknown = versions.filter((version) => version === UNKNOWN_METRIC_VERSION).length;
	if (unknown > 0) {
		return { comparable: false, versions, reason: `${unknown} of ${records.length} record(s) have no metric version (written before the field existed): their definition is unknown, so it is not compared across weeks` };
	}
	const distinct = [...new Set(versions)];
	if (distinct.length > 1) {
		return { comparable: false, versions, reason: `records use different north-star definitions (${distinct.join(", ")}): numbers from different definitions are not comparable across weeks` };
	}
	return { comparable: true, version: distinct[0]!, versions };
}