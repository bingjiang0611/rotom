/**
 * Weekly report: one command that answers "what does the metric say this week" without hand
 * assembling the harvest artifacts. Three sections, each with its own rule about what may be
 * printed:
 *
 * 1. North star v2 overall, per model and per product version, each with a 95% Poisson band and
 *    the same rate recomputed without the single session that carried the most v2 events.
 * 2. Every shipped-but-unmeasured ledger record, against the acceptance metric it declared and
 *    the baseline it recorded, using only sessions that started after its acceptance start.
 * 3. Provider-to-user failures per 100 turns per provider, split before and after the version
 *    switch, because a new runtime mid-week changes the failure profile.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dimensionRates, type RateInterval } from "./harvest-breakdown.ts";
import { dimensionRatesWithoutLargestSession, dominantModel, type PeakAdjustedRate } from "./harvest-models.ts";
import type { Incident, SessionSummary } from "./harvest.ts";
import type { LedgerEntry } from "./ledger.ts";
import { NORTH_STAR_METRIC_VERSION, UNKNOWN_METRIC_VERSION } from "./metric-version.ts";
import { WEEKDAYS, type Weekday } from "./status.ts";
import { acceptanceRows, poissonBand, type AcceptanceRow } from "./weekly-acceptance.ts";

export { acceptanceRows, recentTurnsPerDay, type AcceptanceRow, type AcceptanceStatus } from "./weekly-acceptance.ts";

export const WEEKLY_SCHEMA = "rotom-loop-weekly/v1";

export type WeeklyConfig = {
	/** ISO instant the daily install switched product builds; splits the provider table. */
	switchAt: string;
	/** The weekday the loop is run on. Shown by `loop status`; the report itself does not read it. */
	day?: Weekday;
};

/** The build switch and the weekly day are configured; the report reads no window or arm state. */
export function parseWeeklyConfig(text: string): WeeklyConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("weekly config: invalid JSON");
	}
	const value = parsed as Partial<WeeklyConfig>;
	if (typeof value.switchAt !== "string" || Number.isNaN(Date.parse(value.switchAt))) throw new Error("weekly config: switchAt must be an ISO timestamp");
	if (value.day !== undefined && !WEEKDAYS.includes(value.day)) throw new Error(`weekly config: day must be one of ${WEEKDAYS.join(", ")}`);
	return { switchAt: value.switchAt, ...(value.day ? { day: value.day } : {}) };
}

export type RateRow = {
	key: string;
	turns: number;
	v2: number;
	v2Per100: number | null;
	interval?: RateInterval;
	/** The same rate with this key's largest v2 session removed; `null` when that session had none. */
	sensitivity: { v2Per100: number | null; droppedSessionId: string | null };
};

const per100 = (count: number, turns: number) => (turns > 0 ? Math.round((count / turns) * 1000) / 10 : null);

function rateRows(rows: ReturnType<typeof dimensionRates>, without: Map<string, PeakAdjustedRate>): RateRow[] {
	return rows.map((row) => {
		const adjusted = without.get(row.key);
		return {
			key: row.key,
			turns: row.turns,
			v2: row.northStarV2,
			v2Per100: row.v2Per100,
			...(row.v2Interval ? { interval: row.v2Interval } : {}),
			sensitivity: { v2Per100: adjusted?.v2Per100 ?? null, droppedSessionId: adjusted?.droppedSessionId ?? null },
		};
	});
}

/** Overall, per model (whole session attributed to its dominant model) and per product version. */
export function northStarTables(sessions: readonly SessionSummary[]): { overall: RateRow[]; models: RateRow[]; products: RateRow[]; entries: RateRow[] } {
	const all = () => "all";
	const model = (session: SessionSummary) => dominantModel(session);
	const product = (session: SessionSummary) => session.productVersion;
	// Which entry started the session, not which version it happened to print: an install, a
	// development checkout, or a trace old enough to carry no launcher record.
	const entry = (session: SessionSummary) => session.entry;
	return {
		overall: rateRows(dimensionRates(sessions, all), dimensionRatesWithoutLargestSession(sessions, all)),
		models: rateRows(dimensionRates(sessions, model), dimensionRatesWithoutLargestSession(sessions, model)),
		products: rateRows(dimensionRates(sessions, product), dimensionRatesWithoutLargestSession(sessions, product)),
		entries: rateRows(dimensionRates(sessions, entry), dimensionRatesWithoutLargestSession(sessions, entry)),
	};
}

export type ProviderSegmentRow = {
	segment: "before" | "after";
	provider: string;
	turns: number;
	failures: number;
	per100: number | null;
	interval?: RateInterval;
};

/**
 * Failures the user actually saw: a `provider_error` incident that no later usable answer closed
 * (`recovered` unset), counted against the turns that provider answered. A turn is attributed
 * through the session's model turns, so a session that switched providers splits between them.
 * This is the same predicate the harvest's provider table uses; a test pins the two together.
 */
export function providerSegments(sessions: readonly SessionSummary[], incidents: readonly Incident[], switchAt: string): ProviderSegmentRow[] {
	const switchTime = Date.parse(switchAt);
	const rows = new Map<string, { segment: "before" | "after"; provider: string; turns: number; failures: number }>();
	const key = (segment: "before" | "after", provider: string) => `${segment}\u0000${provider}`;
	// A failure belongs to the segment its session started in: segmenting the numerator by the
	// incident time and the denominator by the session start would list failures against zero turns.
	const segmentOf = new Map<string, "before" | "after">();
	for (const session of sessions) {
		const segment = Date.parse(session.startedAt) >= switchTime ? "after" : "before";
		segmentOf.set(session.sessionId, segment);
		for (const [model, turns] of Object.entries(session.modelTurns)) {
			const provider = model.split("/")[0] ?? "unknown";
			const id = key(segment, provider);
			const row = rows.get(id) ?? { segment, provider, turns: 0, failures: 0 };
			row.turns += turns;
			rows.set(id, row);
		}
	}
	for (const incident of incidents) {
		if (incident.kind !== "provider_error" || incident.detail.recovered === true) continue;
		const segment = segmentOf.get(incident.sessionId);
		if (!segment) continue;
		const provider = String(incident.detail.provider ?? "unknown");
		const id = key(segment, provider);
		const row = rows.get(id) ?? { segment, provider, turns: 0, failures: 0 };
		row.failures += 1;
		rows.set(id, row);
	}
	return [...rows.values()]
		.map((row) => ({ ...row, per100: per100(row.failures, row.turns), ...(poissonBand(row.failures, row.turns) ? { interval: poissonBand(row.failures, row.turns) } : {}) }))
		.sort((left, right) => left.segment.localeCompare(right.segment) || right.turns - left.turns);
}

const band = (interval: RateInterval | undefined) => (interval ? `${interval.low}–${interval.high}` : "N/A");

export type WeeklyReport = {
	generatedAt: string;
	/** Version of the north-star definition that produced this report; see metric-version.ts. */
	metricVersion: string;
	window: { since: string };
	config: WeeklyConfig;
	northStar: ReturnType<typeof northStarTables>;
	records: AcceptanceRow[];
	providerFailures: ProviderSegmentRow[];
	/** Present only when the week was harvested with `--classify`. Shown beside v2, never added to it. */
	modelCorrections?: ModelCorrections;
	/** Replies by requested model and what the provider reported answering; empty before reporting. */
	servedModels?: ServedModelRow[];
};

export type ServedModelRow = { requested: string; reported: string; replies: number };

/** Sums the sessions' `servedModels` counts, most replies first. */
export function servedModelRows(sessions: readonly SessionSummary[]): ServedModelRow[] {
	const counts = new Map<string, number>();
	for (const session of sessions) for (const [key, replies] of Object.entries(session.servedModels ?? {})) counts.set(key, (counts.get(key) ?? 0) + replies);
	return [...counts].map(([key, replies]) => {
		const [requested, reported] = key.split(" → ");
		return { requested: requested ?? key, reported: reported ?? "unreported", replies };
	}).sort((left, right) => right.replies - left.replies || left.requested.localeCompare(right.requested) || left.reported.localeCompare(right.reported));
}

/** What `harvest --classify` reports about its run; the fields the weekly column needs. */
export type ClassifySummary = { version: string; candidates: number; judged: number; unknown: number; skipped: number; confidentCorrection: number };

export type ModelCorrections = {
	version: string;
	turns: number;
	candidates: number;
	judged: number;
	unknown: number;
	/** Confident model-judged corrections (the triage queue), counted only when every candidate was judged. */
	events: number;
	per100: number | null;
	/** The keyword detector's corrections over the same turns, for reading the two side by side. */
	keywordPer100: number | null;
};

/**
 * The model-judged column. A run that left candidates unjudged (a call cap, an unknown verdict)
 * prints its counts but no rate, because a partial count would read as a lower intervention rate.
 */
export function modelCorrections(summary: ClassifySummary, turns: number, incidents: readonly Incident[]): ModelCorrections {
	const complete = summary.judged === summary.candidates && summary.unknown === 0 && summary.skipped === 0;
	const events = incidents.filter((incident) => incident.kind === "user_correction_model").length;
	return {
		version: summary.version,
		turns,
		candidates: summary.candidates,
		judged: summary.judged,
		unknown: summary.unknown,
		events,
		per100: complete ? per100(events, turns) : null,
		keywordPer100: per100(incidents.filter((incident) => incident.kind === "user_correction").length, turns),
	};
}

export function buildWeekly(input: { sessions: readonly SessionSummary[]; incidents: readonly Incident[]; ledger: readonly LedgerEntry[]; config: WeeklyConfig; since: string; now?: Date; ranWithFix?: (session: SessionSummary, firstCommit: string) => boolean; classify?: ClassifySummary }): WeeklyReport {
	const now = input.now ?? new Date();
	const northStar = northStarTables(input.sessions);
	return {
		generatedAt: now.toISOString(),
		metricVersion: NORTH_STAR_METRIC_VERSION,
		window: { since: input.since },
		config: input.config,
		northStar,
		records: acceptanceRows(input.ledger, input.sessions, input.incidents, now, input.ranWithFix, { modelJudged: input.classify !== undefined && input.classify.judged === input.classify.candidates && input.classify.unknown === 0 && input.classify.skipped === 0 }),
		providerFailures: providerSegments(input.sessions, input.incidents, input.config.switchAt),
		...(input.classify ? { modelCorrections: modelCorrections(input.classify, northStar.overall[0]?.turns ?? 0, input.incidents) } : {}),
		servedModels: servedModelRows(input.sessions),
	};
}

const rateTable = (rows: readonly RateRow[], dimension: string) => [
	`| ${dimension} | User turns | v2 | v2 per 100 | v2 95% band | without its largest session |`,
	"| --- | ---: | ---: | ---: | --- | ---: |",
	...rows.map((row) => `| ${row.key} | ${row.turns} | ${row.v2} | ${row.v2Per100 ?? "N/A"} | ${band(row.interval)} | ${row.sensitivity.v2Per100 ?? "N/A"}${row.sensitivity.droppedSessionId ? ` (\`${row.sensitivity.droppedSessionId.slice(0, 8)}\`)` : ""} |`),
	"",
];

export function renderWeekly(report: WeeklyReport): string {
	return [
		"# rotom weekly report",
		"",
		`Generated ${report.generatedAt} · sessions since ${report.window.since} · switch at ${report.config.switchAt}`,
		`North-star definition ${report.metricVersion ?? UNKNOWN_METRIC_VERSION}. Numbers are only comparable across weeks that share this definition.`,
		"",
		"Local, private output. Rates are per 100 user turns with a 95% Poisson band: a rough sampling band, not a confidence statement.",
		"",
		"## North star v2",
		"",
		"### Overall",
		"",
		...rateTable(report.northStar.overall, "Scope"),
		"### Per model",
		"",
		"Observed data, not a comparison: each session is attributed to the model that answered most of its turns, and the work each model was asked to do differs. Selection bias is not excluded.",
		"",
		...rateTable(report.northStar.models, "Model"),
		"### Per product version",
		"",
		"Only sessions whose trace recorded the product version they ran.",
		"",
		...rateTable(report.northStar.products, "Product version"),
		"",
		"### Entry",
		"",
		...rateTable(report.northStar.entries, "Entry"),
		...modelCorrectionSection(report.modelCorrections),
		...servedModelSection(report.servedModels ?? []),
		"## Shipped records still waiting for evidence",
		"",
		"`decision=shipped` with `evidence=unmeasured`. Status uses only sessions that started after the record's own acceptance start. Below the record's exposure (the turns where its baseline predicts ten events) the status is `insufficient-exposure` and no verdict is offered; at or above it the verdict is an exact one-sided Poisson rate test at alpha 0.05, and `no-change` means only that no difference was shown.",
		"",
		"| Record | Metric | Turns | Exposure | Days to exposure | Observed per 100 | Baseline per 100 | Status | Note |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |",
		...(report.records.length
			? report.records.map((row) => `| \`${row.id.replace(/^L-\d{4}-\d{2}-\d{2}-/u, "")}\` | ${row.metric ?? "—"} | ${row.turns} | ${row.minimumTurns ?? "—"} | ${row.daysToExposure ?? "—"} | ${row.observedPer100 ?? "N/A"} | ${row.baselinePer100 ?? "N/A"} | ${row.status} | ${row.note} |`)
			: ["| none | — | 0 | N/A | N/A | — | every shipped record carries measured evidence |"]),
		"",
		"## Provider failures per 100 turns, before and after the switch",
		"",
		"Counted only when the failure reached the user (never closed by a usable answer), against the turns that provider answered. The harvest's provider table counts the same incidents; its `recovered` column is the complement.",
		"",
		"| Segment | Provider | Turns | User-visible failures | Per 100 turns | 95% band |",
		"| --- | --- | ---: | ---: | ---: | --- |",
		...(report.providerFailures.length
			? report.providerFailures.map((row) => `| ${row.segment} | ${row.provider} | ${row.turns} | ${row.failures} | ${row.per100 ?? "N/A"} | ${band(row.interval)} |`)
			: ["| — | none | 0 | 0 | N/A | N/A |"]),
		"",
	].join("\n");
}

function servedModelSection(rows: readonly ServedModelRow[]): string[] {
	const head = ["## Models the provider reported", ""];
	const reported = rows.filter((row) => row.reported !== "unreported");
	if (reported.length === 0) return [...head, "No reply in the window carried a reported model (builds before reporting, or a provider that reports none). A backend change behind a requested model would not show here.", ""];
	const requested = new Map<string, Set<string>>();
	for (const row of reported) requested.set(row.requested, (requested.get(row.requested) ?? new Set()).add(row.reported));
	const mixed = [...requested].filter(([, names]) => names.size > 1).map(([name]) => name);
	return [
		...head,
		"What the provider said answered each reply. Use it before comparing weeks: a change here means the rates may have moved with the model, not with rotom.",
		"",
		...(mixed.length ? [`**More than one reported model answered ${mixed.map((name) => `\`${name}\``).join(", ")} in this window: do not read a week-over-week change on it as a rotom effect without splitting by reported model.**`, ""] : []),
		"| Requested | Reported | Replies |",
		"| --- | --- | ---: |",
		...rows.map((row) => `| ${row.requested} | ${row.reported} | ${row.replies} |`),
		"",
	];
}

function modelCorrectionSection(row: ModelCorrections | undefined): string[] {
	const head = ["## Model-judged corrections (beside v2, not part of it)", ""];
	if (!row) return [...head, "Not run this week: pass `--classify` to judge the window's candidates with qoder/dfmodel.", ""];
	return [
		...head,
		"Confident (>= 0.7) corrections judged by qoder/dfmodel among user messages that follow a finished reply, per 100 user turns. Messages after an unfinished reply are not judged, so this is a lower bound. Holdout on 2026-12-01: recall 86.7% (13/15), precision 92.9% (13/14, 95% band 68.5-98.7%). No rate is printed unless every candidate was judged.",
		"",
		"| Classifier | User turns | Candidates | Judged | Unknown | Model corrections | Per 100 | Keyword corrections per 100 |",
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		`| \`${row.version}\` | ${row.turns} | ${row.candidates} | ${row.judged} | ${row.unknown} | ${row.events} | ${row.per100 ?? "N/A (not every candidate judged)"} | ${row.keywordPer100 ?? "N/A"} |`,
		"",
		// A capped run judges a slice; a run with unusable verdicts has calls that produced nothing.
		// Both print counts only, but they need different next steps, so they get different lines.
		...(row.judged < row.candidates && row.unknown === 0
			? [`Truncated: judged ${row.judged} of ${row.candidates} candidates; no rate is reported this week. Judge the backlog with \`--classify-limit all\` before reading a rate.`, ""]
			: row.unknown > 0
				? [`${row.unknown} of ${row.candidates} candidates got no usable verdict; no rate is reported this week.`, ""]
				: []),
	];
}

/** Writes `weekly-<YYYY-MM-DD>/` under the private loop directory and returns it. */
export async function writeWeekly(outRoot: string, report: WeeklyReport): Promise<string> {
	const { mkdir, lstat } = await import("node:fs/promises");
	const directory = join(outRoot, `weekly-${report.generatedAt.slice(0, 10)}`);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const info = await lstat(directory);
	if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`refusing non-directory or symlink output: ${directory}`);
	await writeFile(join(directory, "report.md"), renderWeekly(report), { mode: 0o600 });
	await writeFile(join(directory, "summary.json"), `${JSON.stringify({ schema: WEEKLY_SCHEMA, ...report }, null, 2)}\n`, { mode: 0o600 });
	return directory;
}
