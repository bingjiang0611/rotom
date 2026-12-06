/**
 * `loop label-check`: compares the correction detector's current hits with a private label file,
 * by incident id only, so a revised detector can be measured on the machine that holds the
 * sessions without reading a single message again. Labels and ids never leave that machine.
 */

export type CorrectionLabel = { id: string; label: "TP" | "FP"; subtype?: string };

/** One label per line; `incident` is `<sessionId>:<entryId>` or a bare entry id. */
export function parseCorrectionLabels(text: string): CorrectionLabel[] {
	return text.split("\n").filter((line) => line.trim()).map((line, index) => {
		const value = JSON.parse(line) as { incident?: unknown; label?: unknown; subtype?: unknown };
		const incident = value.incident;
		const id = typeof incident === "string" ? incident
			: incident && typeof incident === "object" && typeof (incident as { sessionId?: unknown }).sessionId === "string" && typeof (incident as { entryId?: unknown }).entryId === "string"
				? `${(incident as { sessionId: string }).sessionId}:${(incident as { entryId: string }).entryId}`
				: "";
		if (!id) throw new Error(`label line ${index + 1} needs an incident id`);
		if (value.label !== "TP" && value.label !== "FP") throw new Error(`label line ${index + 1} label must be TP or FP`);
		return { id, label: value.label, ...(typeof value.subtype === "string" ? { subtype: value.subtype } : {}) };
	});
}

export type LabelCheck = {
	covered: number;
	notCovered: number;
	tpKept: number;
	tpLost: number;
	fpKept: number;
	fpRemoved: number;
	/** Precision over hits whose label is known. */
	labeledPrecision: number | null;
	/** Share of labeled true corrections the detector still finds. */
	labeledRecall: number | null;
	unlabeledHits: string[];
	lostTp: string[];
	keptFp: string[];
};

/**
 * `hits` are the current user_correction incidents and `sessions` the session ids the harvest
 * covered. A label whose session is not covered says nothing about the revision and is counted
 * apart, so a shorter window is not mistaken for lost recall.
 */
export function checkLabels(labels: readonly CorrectionLabel[], hits: readonly { sessionId: string; entryId: string }[], sessions: ReadonlySet<string>): LabelCheck {
	const hitIds = new Set(hits.map((hit) => `${hit.sessionId}:${hit.entryId}`));
	const hitEntries = new Set(hits.map((hit) => hit.entryId));
	const isHit = (id: string) => (id.includes(":") ? hitIds.has(id) : hitEntries.has(id));
	const isCovered = (id: string) => !id.includes(":") || sessions.has(id.slice(0, id.lastIndexOf(":")));
	const labeled = new Set<string>();
	const result: LabelCheck = { covered: 0, notCovered: 0, tpKept: 0, tpLost: 0, fpKept: 0, fpRemoved: 0, labeledPrecision: null, labeledRecall: null, unlabeledHits: [], lostTp: [], keptFp: [] };
	for (const label of labels) {
		labeled.add(label.id);
		if (!isCovered(label.id)) {
			result.notCovered++;
			continue;
		}
		result.covered++;
		const hit = isHit(label.id);
		if (label.label === "TP") hit ? result.tpKept++ : (result.tpLost++, result.lostTp.push(label.id));
		else hit ? (result.fpKept++, result.keptFp.push(label.id)) : result.fpRemoved++;
	}
	for (const hit of hits) {
		const full = `${hit.sessionId}:${hit.entryId}`;
		if (!labeled.has(full) && !labeled.has(hit.entryId)) result.unlabeledHits.push(full);
	}
	const kept = result.tpKept + result.fpKept;
	result.labeledPrecision = kept > 0 ? result.tpKept / kept : null;
	const truths = result.tpKept + result.tpLost;
	result.labeledRecall = truths > 0 ? result.tpKept / truths : null;
	return result;
}

export type ClassifierCheck = {
	labels: number;
	judged: number;
	notJudged: number;
	labeledCorrections: number;
	judgedCorrection: number;
	truePositive: number;
	recall: number | null;
	precision: number | null;
	/** The triage queue's view: corrections judged with at least `queueConfidence`. */
	queue: { judged: number; truePositive: number; precision: number | null };
	/** The same scores with labels of subtype `boundary` left out: messages the standard reads either way. */
	withoutBoundary: { labels: number; recall: number | null; precision: number | null };
	missed: string[];
	falseHits: string[];
};

/** Subtype a labeler gives a message the labeling standard reads both ways, decided before seeing verdicts. */
export const BOUNDARY_SUBTYPE = "boundary";

/**
 * Scores cached classifier verdicts against labels by id. A labeled message with no verdict yet is
 * counted apart, never as a miss, so an unfinished run does not read as low recall.
 */
export function checkClassifier(labels: readonly CorrectionLabel[], verdicts: ReadonlyMap<string, { correction: boolean; confidence?: number }>, queueConfidence = 0.7): ClassifierCheck {
	const score = (subset: readonly CorrectionLabel[]) => {
		let corrections = 0, judgedCorrection = 0, truePositive = 0, queued = 0, queuedTrue = 0;
		for (const label of subset) {
			const verdict = verdicts.get(label.id);
			if (!verdict) continue;
			if (label.label === "TP") corrections++;
			if (verdict.correction) judgedCorrection++;
			if (label.label === "TP" && verdict.correction) truePositive++;
			if (verdict.correction && (verdict.confidence ?? 0) >= queueConfidence) {
				queued++;
				if (label.label === "TP") queuedTrue++;
			}
		}
		return { corrections, judgedCorrection, truePositive, queued, queuedTrue, recall: corrections ? truePositive / corrections : null, precision: judgedCorrection ? truePositive / judgedCorrection : null };
	};
	const all = score(labels);
	const clear = labels.filter((label) => label.subtype !== BOUNDARY_SUBTYPE);
	const withoutBoundary = score(clear);
	const result: ClassifierCheck = {
		labels: labels.length,
		judged: labels.filter((label) => verdicts.has(label.id)).length,
		notJudged: labels.filter((label) => !verdicts.has(label.id)).length,
		labeledCorrections: all.corrections,
		judgedCorrection: all.judgedCorrection,
		truePositive: all.truePositive,
		recall: all.recall,
		precision: all.precision,
		queue: { judged: all.queued, truePositive: all.queuedTrue, precision: all.queued ? all.queuedTrue / all.queued : null },
		withoutBoundary: { labels: clear.length, recall: withoutBoundary.recall, precision: withoutBoundary.precision },
		missed: [],
		falseHits: [],
	};
	for (const label of labels) {
		const verdict = verdicts.get(label.id);
		if (label.label === "TP" && verdict && !verdict.correction) result.missed.push(label.id);
		if (label.label === "FP" && verdict?.correction) result.falseHits.push(label.id);
	}
	return result;
}

export type LabelAgreement = {
	/** Messages both labelers labeled. */
	both: number;
	onlyA: number;
	onlyB: number;
	/** Confusion over shared messages: first letter is A's label, second B's. */
	tpTp: number;
	tpFp: number;
	fpTp: number;
	fpFp: number;
	observed: number | null;
	/** Cohen's kappa: agreement beyond what the two labelers' base rates give by chance. */
	kappa: number | null;
	/** 2·both-TP / (A's TP + B's TP): agreement on corrections, which raw agreement hides when they are rare. */
	positiveAgreement: number | null;
	negativeAgreement: number | null;
	/** Disagreements counted by A's subtype, or `none`; ids stay local. */
	disagreementsBySubtype: Record<string, number>;
	disagreements: string[];
	/** Labels both labelers agree on, A's subtype kept: the set to score a classifier on. */
	consensus: CorrectionLabel[];
};

/** Compares two independent label files for the same messages, matched by id. */
export function compareLabels(a: readonly CorrectionLabel[], b: readonly CorrectionLabel[]): LabelAgreement {
	const byId = new Map(b.map((label) => [label.id, label]));
	const aIds = new Set(a.map((label) => label.id));
	let tpTp = 0, tpFp = 0, fpTp = 0, fpFp = 0;
	const disagreementsBySubtype: Record<string, number> = {};
	const disagreements: string[] = [];
	const consensus: CorrectionLabel[] = [];
	for (const label of a) {
		const other = byId.get(label.id);
		if (!other) continue;
		if (label.label === "TP" && other.label === "TP") tpTp++;
		else if (label.label === "TP") tpFp++;
		else if (other.label === "TP") fpTp++;
		else fpFp++;
		if (label.label === other.label) consensus.push(label);
		else {
			const key = label.subtype ?? "none";
			disagreementsBySubtype[key] = (disagreementsBySubtype[key] ?? 0) + 1;
			disagreements.push(label.id);
		}
	}
	const both = tpTp + tpFp + fpTp + fpFp;
	const observed = both ? (tpTp + fpFp) / both : null;
	const aTp = (tpTp + tpFp) / (both || 1), bTp = (tpTp + fpTp) / (both || 1);
	const chance = aTp * bTp + (1 - aTp) * (1 - bTp);
	const kappa = both && observed !== null && chance < 1 ? (observed - chance) / (1 - chance) : null;
	const positives = 2 * tpTp + tpFp + fpTp, negatives = 2 * fpFp + tpFp + fpTp;
	return {
		both,
		onlyA: a.filter((label) => !byId.has(label.id)).length,
		onlyB: b.filter((label) => !aIds.has(label.id)).length,
		tpTp, tpFp, fpTp, fpFp,
		observed,
		kappa,
		positiveAgreement: positives ? (2 * tpTp) / positives : null,
		negativeAgreement: negatives ? (2 * fpFp) / negatives : null,
		disagreementsBySubtype,
		disagreements,
		consensus,
	};
}
