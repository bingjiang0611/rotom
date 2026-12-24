/**
 * Harvest output: walking the sessions root and writing the private
 * `~/.rotom/loop/harvest-<stamp>/` directory. Analysis of one session lives in
 * `harvest.ts`; the report text and the weekly metric live in `harvest-report.ts`.
 */
import { CLASSIFIER_VERSION, classifyAll, QUEUE_CONFIDENCE, type Complete } from "./classifier.ts";
import type { ClassifySummary } from "./weekly.ts";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type CompactionObservation, analyzeCompactions, compactionMetrics } from "./compaction-harvest.ts";
import { HARVEST_SCHEMA, type FrictionSummary, type Incident, type SessionSummary, type TurnCandidate, analyzeSession, createHarvestShared, readFrictionSummary } from "./harvest.ts";
import { applyRoutineRepeats, markRoutineRepeats } from "./harvest-repeat.ts";
import { renderReport, type SkipCounts, type SkipReason } from "./harvest-report.ts";
import { NORTH_STAR_METRIC_VERSION } from "./metric-version.ts";
import { type ToolUseObservation, analyzeToolUse, toolUseMetrics } from "./tool-use-harvest.ts";
import { weeklyMetrics } from "./harvest-report.ts";

export { isoWeek, renderReport, triageScore, weeklyMetrics, type SkipCounts, type SkipReason, type WeekMetric } from "./harvest-report.ts";

function bump(counts: SkipCounts, reason: SkipReason): void {
	counts[reason] = (counts[reason] ?? 0) + 1;
}

/** Directory names the product writes beside sessions; none of them is a user session file. */
const ARTIFACT_SEGMENTS = new Set(["observability", "observation-pack"]);

function isArtifactSegment(name: string): boolean {
	return ARTIFACT_SEGMENTS.has(name) || name.includes("subagent");
}

/** A session file lives at `<cwd>/<name>.jsonl` or `<cwd>/<store>/<id>/<name>.jsonl`; deeper is an artifact tree. */
const MAX_DEPTH = 4;

async function sessionFiles(root: string): Promise<{ files: string[]; skipped: SkipCounts }> {
	const files: string[] = [];
	const skipped: SkipCounts = {};
	const walk = async (directory: string, depth: number): Promise<void> => {
		if (depth > MAX_DEPTH) {
			bump(skipped, "deep-directory");
			return;
		}
		const items = await readdir(directory, { withFileTypes: true });
		for (const item of items) {
			const path = join(directory, item.name);
			if (item.isSymbolicLink()) {
				bump(skipped, "symlink");
				continue;
			}
			if (item.isDirectory()) {
				if (isArtifactSegment(item.name)) {
					bump(skipped, "artifact-store");
					continue;
				}
				await walk(path, depth + 1);
			} else if (item.isFile() && item.name.endsWith(".jsonl")) {
				files.push(path);
			}
		}
	};
	await walk(root, 0);
	return { files: files.sort(), skipped };
}

async function readOptional(path: string): Promise<string[] | undefined> {
	try {
		const info = await lstat(path);
		if (!info.isFile()) return undefined;
		return (await readFile(path, "utf8")).split("\n");
	} catch {
		return undefined;
	}
}

async function ensurePrivateDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 });
	const info = await lstat(path);
	if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`refusing non-directory or symlink output: ${path}`);
}

export function defaultSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
	const agentDir = env.PI_CODING_AGENT_DIR || join(env.HOME ?? "", ".pi", "agent");
	return join(agentDir, "sessions");
}

export function defaultLoopDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.ROTOM_LOOP_DIR || join(env.HOME ?? "", ".rotom", "loop");
}

export type HarvestOptions = {
	sessionsDir: string;
	outRoot: string;
	since: Date;
	now?: Date;
	excerpts: boolean;
	/** Optional override path to `friction.jsonl`; defaults to `<outRoot>/friction.jsonl`. */
	frictionPath?: string;
	/** Judge every turn after a finished reply with the correction classifier; off unless asked. */
	classify?: { complete: Complete; cachePath: string; limit?: number; only?: ReadonlySet<string> };
};

export async function harvest(options: HarvestOptions): Promise<{ outDir: string; sessions: SessionSummary[]; incidents: Incident[]; compactions: CompactionObservation[]; toolUse: ToolUseObservation[]; skipped: SkipCounts; friction?: FrictionSummary; classify?: ClassifySummary }> {
	const now = options.now ?? new Date();
	const sessionsDir = resolve(options.sessionsDir);
	const rootInfo = await lstat(sessionsDir).catch(() => undefined);
	if (!rootInfo?.isDirectory()) throw new Error(`sessions directory not found: ${sessionsDir} (set --sessions or PI_CODING_AGENT_DIR)`);
	const { files, skipped } = await sessionFiles(sessionsDir);
	const sessions: SessionSummary[] = [];
	const incidents: Incident[] = [];
	const compactions: CompactionObservation[] = [];
	const pendingCompactions: Array<{ lines: readonly string[]; incidents: Incident[] }> = [];
	const seenCompactions = new Set<string>();
	const toolUse: ToolUseObservation[] = [];
	const seenToolEntries = new Set<string>();
	const shared = createHarvestShared();
	if (options.classify) shared.turnCandidates = [];
	for (const file of files) {
		const info = await lstat(file);
		if (info.mtime < options.since) {
			bump(skipped, "outside-window");
			continue;
		}
		const lines = await readOptional(file);
		if (!lines) {
			bump(skipped, "unreadable");
			continue;
		}
		const tracePath = join(dirname(file), "observability", `${basename(file).replace(/\.jsonl$/u, "")}.trace.jsonl`);
		const result = analyzeSession(lines, { sessionFile: file, excerpts: options.excerpts, traceLines: await readOptional(tracePath), shared, fileMtimeMs: info.mtimeMs });
		if (!result) {
			bump(skipped, "not-a-session");
			continue;
		}
		if (result.session.userTurns === 0) {
			bump(skipped, "no-user-turns");
			continue;
		}
		sessions.push(result.session);
		incidents.push(...result.incidents);
		pendingCompactions.push({ lines, incidents: result.incidents });
		const observed = analyzeToolUse(lines, seenToolEntries);
		if (observed) toolUse.push(observed);
	}

	applyRoutineRepeats(sessions, markRoutineRepeats(shared), incidents);
	// Compaction intervention windows read the same marked incidents, so routine repeats
	// cannot leak into the post-compaction rates either.
	for (const pending of pendingCompactions) {
		compactions.push(...analyzeCompactions(pending.lines, pending.incidents, seenCompactions));
	}
	const classified = options.classify && shared.turnCandidates ? await classifyTurns(shared.turnCandidates, sessions, options.classify, incidents) : undefined;

	const stamp = now.toISOString().replace(/[:.]/gu, "-");
	const outRoot = resolve(options.outRoot);
	const frictionResult = await readFrictionSummary(options.frictionPath ?? join(outRoot, "friction.jsonl"), { since: options.since });
	const friction = frictionResult.present && frictionResult.summary.total > 0 ? frictionResult.summary : undefined;
	await ensurePrivateDirectory(outRoot);
	const outDir = join(outRoot, `harvest-${stamp}`);
	await ensurePrivateDirectory(outDir);
	const write = (name: string, body: string) => writeFile(join(outDir, name), body, { mode: 0o600, flag: "wx" });
	const since = options.since.toISOString();
	await write("sessions.jsonl", sessions.map((session) => JSON.stringify(session)).join("\n") + (sessions.length ? "\n" : ""));
	await write("incidents.jsonl", incidents.map((incident) => JSON.stringify(incident)).join("\n") + (incidents.length ? "\n" : ""));
	if (classified) {
		// Ids and flags only: labeling reads the sessions themselves, so no message text is copied here.
		await write("candidates.jsonl", classified.candidates.map((item) => JSON.stringify(item)).join("\n") + (classified.candidates.length ? "\n" : ""));
		await write("classify.json", `${JSON.stringify(classified.summary, null, 2)}\n`);
	}
	await write("compactions.jsonl", compactions.map((compaction) => JSON.stringify(compaction)).join("\n") + (compactions.length ? "\n" : ""));
	// Tool names and counts per session; no arguments, paths or result text.
	await write("tool-use.jsonl", toolUse.map((observation) => JSON.stringify(observation)).join("\n") + (toolUse.length ? "\n" : ""));
	await write(
		"summary.json",
		`${JSON.stringify({ schema: HARVEST_SCHEMA, generatedAt: now.toISOString(), metricVersion: NORTH_STAR_METRIC_VERSION, since, sessionsDir, excerpts: options.excerpts, sessions: sessions.length, incidents: incidents.length, skipped, weeks: weeklyMetrics(sessions), compactions: compactionMetrics(compactions), toolUse: toolUseMetrics(toolUse), ...(friction ? { friction } : {}) }, null, 2)}\n`,
	);
	await write(
		"report.md",
		renderReport({
			generatedAt: now.toISOString(),
			metricVersion: NORTH_STAR_METRIC_VERSION,
			since,
			sessionsDir,
			sessions,
			incidents,
			skipped,
			compactions,
			toolUse,
			friction,
		}),
	);
	return { outDir, sessions, incidents, compactions, toolUse, skipped, ...(friction ? { friction } : {}), ...(classified ? { classify: classified.summary } : {}) };
}

/** Runs the classifier over the window's candidates and adds a model-judged incident per confident correction. */
async function classifyTurns(candidates: TurnCandidate[], sessions: SessionSummary[], options: NonNullable<HarvestOptions["classify"]>, incidents: Incident[]) {
	const bySession = new Map(sessions.map((session) => [session.sessionId, session]));
	// `only` narrows judging to labeled messages while a rubric is tuned; the rest is left unjudged.
	const judged = options.only ? candidates.filter((item) => options.only?.has(`${item.sessionId}:${item.entryId}`)) : candidates;
	const result = await classifyAll(judged, options);
	let confident = 0;
	for (const candidate of candidates) {
		const verdict = result.verdicts.get(`${candidate.sessionId}:${candidate.entryId}`);
		if (!verdict?.correction || verdict.confidence < QUEUE_CONFIDENCE) continue;
		confident++;
		const session = bySession.get(candidate.sessionId);
		// Counted on the session so the triage queue sees it; north star v2 is computed elsewhere and does not.
		if (session) session.incidentCounts.user_correction_model = (session.incidentCounts.user_correction_model ?? 0) + 1;
		incidents.push({ kind: "user_correction_model", sessionId: candidate.sessionId, sessionFile: session?.sessionFile ?? "", entryId: candidate.entryId, timestamp: candidate.timestamp, detail: { model: candidate.model, confidence: verdict.confidence, keyword: candidate.keyword, version: CLASSIFIER_VERSION } });
	}
	const verdicts = [...result.verdicts.values()];
	return {
		candidates: candidates.map((item) => ({ id: `${item.sessionId}:${item.entryId}`, keyword: item.keyword, model: item.model })),
		summary: { version: CLASSIFIER_VERSION, candidates: candidates.length, judged: result.verdicts.size, keywordHits: candidates.filter((item) => item.keyword).length, cached: result.cached, called: result.called, unknown: result.unknown, skipped: result.skipped, judgedCorrection: verdicts.filter((verdict) => verdict.correction).length, confidentCorrection: confident },
	};
}
