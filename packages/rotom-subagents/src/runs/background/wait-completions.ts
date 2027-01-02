import type { ArtifactPaths, SubagentState, WaitCompletion, WaitCompletionChild } from "../../shared/types.ts";
import type { AsyncRunSummary } from "./async-status.ts";
import { readCompletionReplay, writeCompletionReplay } from "./completion-replay.ts";
import { matchesRunner } from "./runner-identity.ts";
import { readRunnerResult } from "./result-files.ts";

function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Project a terminal result payload into the slim shape that is safe to surface in
 * tool_result details: run identity, per-child outcome, and the artifact trail.
 * Output text is deliberately excluded — it already travels in the tool result
 * content, and duplicating it in details would double the payload for every wait.
 */
export function toWaitCompletion(data: Record<string, unknown>, runId: string): WaitCompletion {
	const results = Array.isArray(data.results)
		? data.results.flatMap((entry): WaitCompletionChild[] => {
			if (entry === null || typeof entry !== "object") return [];
			const child = entry as Record<string, unknown>;
			const outputState = child.outputState === "present" || child.outputState === "absent" || child.outputState === "unknown"
				? child.outputState
				: undefined;
			const artifactPaths = child.artifactPaths !== null && typeof child.artifactPaths === "object"
				? (child.artifactPaths as Partial<ArtifactPaths>)
				: undefined;
			const agent = asNonEmptyString(child.agent);
			const childRunId = asNonEmptyString(child.runId);
			const error = asNonEmptyString(child.error);
			const model = asNonEmptyString(child.model);
			return [{
				...(agent ? { agent } : {}),
				...(childRunId ? { runId: childRunId } : {}),
				...(typeof child.success === "boolean" ? { success: child.success } : {}),
				...(outputState ? { outputState } : {}),
				...(error ? { error } : {}),
				...(model ? { model } : {}),
				...(artifactPaths ? { artifactPaths } : {}),
			}];
		})
		: undefined;
	const agent = asNonEmptyString(data.agent);
	const mode = asNonEmptyString(data.mode);
	const state = asNonEmptyString(data.state);
	return {
		runId,
		...(agent ? { agent } : {}),
		...(mode ? { mode } : {}),
		...(state ? { state } : {}),
		...(typeof data.success === "boolean" ? { success: data.success } : {}),
		...(results && results.length > 0 ? { results } : {}),
	};
}

/**
 * Record a consumed terminal payload for later surfacing by subagent_wait, pruning
 * stale entries with the same TTL that dedupes completion notifications. The result
 * file is deleted after delivery, so this record is the only in-process source once
 * the watcher has consumed it.
 */
export function recordWaitCompletion(
	state: SubagentState,
	runId: string,
	data: Record<string, unknown>,
	now: number,
	ttlMs: number,
	persistence?: { resultsDir: string; sessionId: string },
): void {
	const store = state.completedResults ??= new Map();
	for (const [key, entry] of store) {
		if (now - entry.seenAt > ttlMs) store.delete(key);
	}
	let completion = toWaitCompletion(data, runId);
	const sessionId = persistence?.sessionId ?? asNonEmptyString(data.sessionId);
	const runnerProcessInstanceId = asNonEmptyString(data.runnerProcessInstanceId);
	const active = state.asyncJobs?.get(runId);
	if (active && !matchesRunner({ runId, sessionId, runnerProcessInstanceId }, active)) return;
	if (persistence) {
		try {
			completion = writeCompletionReplay({
				...persistence,
				runId,
				completion,
				data,
				now,
				ttlMs,
			}).completion;
		} catch (error) {
			console.error(`Failed to persist completion replay for '${runId}':`, error);
		}
	}
	store.set(runId, { seenAt: now, completion, sessionId, runnerProcessInstanceId });
}

/**
 * Terminal payloads for the runs a wait covered: the watcher's in-memory record
 * first, then the not-yet-consumed result file. Result files are written atomically,
 * so a direct read never observes a torn write; the read is deliberately read-only —
 * the watcher owns notification and cleanup.
 */
export function collectWaitCompletions(terminal: AsyncRunSummary[], state: SubagentState, resultsDir: string): WaitCompletion[] | undefined {
	if (terminal.length === 0) return undefined;
	const completions: WaitCompletion[] = [];
	for (const run of terminal) {
		const expected = { runId: run.id, sessionId: run.sessionId, runnerProcessInstanceId: run.runnerProcessInstanceId };
		const recorded = state.completedResults?.get(run.id);
		if (recorded && matchesRunner(expected, recorded)) {
			completions.push(recorded.completion);
			continue;
		}
		try {
			const result = readRunnerResult(resultsDir, expected);
			if (result) {
				completions.push(toWaitCompletion(result.data, run.id));
				continue;
			}
		} catch (error) {
			throw new Error(`Failed to read subagent result '${run.id}': ${errorMessage(error)}`, { cause: error });
		}
		// A watcher might already have consumed this attempt while another
		// runner now owns the same public result path.
		try {
			const replay = readCompletionReplay(resultsDir, run.id, { sessionId: run.sessionId, repair: false });
			if (replay && matchesRunner(expected, replay)) completions.push(replay.completion);
		} catch (error) {
			throw new Error(`Failed to read completion replay for '${run.id}': ${errorMessage(error)}`, { cause: error });
		}
	}
	return completions.length > 0 ? completions : undefined;
}
