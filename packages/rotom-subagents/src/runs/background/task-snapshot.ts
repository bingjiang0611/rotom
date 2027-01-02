/**
 * Read-only task snapshot for the in-process RPC task API (R2).
 *
 * The snapshot reports what this session instance can prove right now:
 * - in-memory async jobs tracked by the extension,
 * - active async run markers on disk with their status file read as-is,
 * - an explicitly requested run resolved read-only,
 * - persisted delivery records.
 *
 * It never reconciles stale runs, rewrites status files, removes result files,
 * starts work or sends input. Absence from the list is not a terminal state:
 * `complete` only says the returned scope was not truncated.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { firstPublicAgentName, firstPublicName, PUBLIC_NAME_MAX_LENGTH, publicRunIdentity, sanitizeDisplayText, truncateDisplayText } from "../../shared/display-text.ts";
import { readStatus } from "../../shared/utils.ts";
import type { AsyncJobState, AsyncStatus, ModelAttempt, SubagentState, Usage } from "../../shared/types.ts";
import { readActiveRunIndex } from "./active-run-index.ts";
import { resolveAsyncRunLocation } from "./async-resume.ts";
import { deliveryAttemptId, type DeliveryRecord } from "./delivery-ledger.ts";
import { hasRunnerConflict } from "./runner-identity.ts";

export const TASK_SNAPSHOT_MAX_TASKS = 200;
export const TASK_SNAPSHOT_MAX_DELIVERIES = 50;
const MAX_LABEL_LENGTH = PUBLIC_NAME_MAX_LENGTH;
const MAX_ACTIVE_MARKERS = 512;
const MAX_MODEL_ATTEMPTS = 8;
const MAX_ATTEMPT_ERROR_LENGTH = 240;

export const TASK_SNAPSHOT_STATES = ["queued", "running", "complete", "failed", "paused", "stopped", "rejected"] as const;
export type TaskSnapshotState = typeof TASK_SNAPSHOT_STATES[number];
export type TaskSnapshotKind = "subagent" | "workflow" | "step";

/** One model attempt with its own proven error and usage. Missing evidence is omitted, not zero. */
export interface TaskSnapshotModelAttempt {
	model: string;
	success: boolean;
	error?: string;
	usage?: Usage;
}

export interface TaskSnapshotTask {
	runId: string;
	attemptId: string;
	kind: TaskSnapshotKind;
	state: TaskSnapshotState;
	label: string;
	/** Independent public title (explicit label, phase, role name, or stable step ordinal). Never prompt text. */
	displayTitle?: string;
	/** Proven primary agent role for this task. */
	agentName?: string;
	/** Per-attempt model evidence in attempt order; each attempt owns its error and usage. */
	modelAttempts?: TaskSnapshotModelAttempt[];
	canInspect: boolean;
	canStop: boolean;
	parentId?: string;
	childId?: string;
	toolCallId?: string;
}

export interface TaskSnapshot {
	sessionId: string;
	revision: number;
	complete: boolean;
	tasks: TaskSnapshotTask[];
	deliveries: DeliveryRecord[];
}

export type TaskSnapshotErrorCode = "not_found" | "invalid_params";

export class TaskSnapshotError extends Error {
	readonly code: TaskSnapshotErrorCode;

	constructor(code: TaskSnapshotErrorCode, message: string) {
		super(message);
		this.name = "TaskSnapshotError";
		this.code = code;
	}
}

export interface TaskSnapshotDeps {
	sessionId: string;
	state?: SubagentState;
	asyncDirRoot: string;
	resultsDir: string;
	/** Session revision source: called only when the observed signature changed. */
	revision: (signature: string) => number;
	deliveries?: { records: DeliveryRecord[]; complete: boolean };
	maxTasks?: number;
	maxDeliveries?: number;
}

interface TaskEvidence {
	task: TaskSnapshotTask;
	startedAt: number;
}

function firstSafeName(...values: unknown[]): string | undefined {
	return firstPublicName(values, MAX_LABEL_LENGTH);
}

function firstSafeAgentRole(value: unknown): string | undefined {
	return firstPublicAgentName([value], MAX_LABEL_LENGTH);
}

function uniqueNames(values: readonly unknown[] | undefined, nameFor: (value: unknown) => string | undefined): string[] {
	const names: string[] = [];
	for (const value of values ?? []) {
		const name = nameFor(value);
		if (name && !names.includes(name)) names.push(name);
	}
	return names;
}

function publicUsage(value: unknown): Usage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const usage = value as Record<string, unknown>;
	const keys = ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const;
	for (const key of keys) {
		const field = usage[key];
		if (typeof field !== "number" || !Number.isFinite(field) || field < 0) return undefined;
	}
	return {
		input: usage.input as number,
		output: usage.output as number,
		cacheRead: usage.cacheRead as number,
		cacheWrite: usage.cacheWrite as number,
		cost: usage.cost as number,
		turns: usage.turns as number,
	};
}

function publicModelAttempts(value: unknown): TaskSnapshotModelAttempt[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const attempts: TaskSnapshotModelAttempt[] = [];
	for (const entry of value) {
		if (attempts.length >= MAX_MODEL_ATTEMPTS) break;
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Partial<ModelAttempt>;
		const model = firstSafeName(record.model);
		if (!model) continue;
		const rawError = typeof record.error === "string" ? sanitizeDisplayText(record.error.slice(0, MAX_ATTEMPT_ERROR_LENGTH * 4)) : "";
		const error = rawError ? truncateDisplayText(rawError, MAX_ATTEMPT_ERROR_LENGTH) : undefined;
		const usage = publicUsage(record.usage);
		attempts.push({
			model,
			success: record.success === true,
			...(error ? { error } : {}),
			...(usage ? { usage } : {}),
		});
	}
	return attempts.length > 0 ? attempts : undefined;
}

type SnapshotStep = NonNullable<AsyncStatus["steps"]>[number];

/** Run-level title and role name from the active/first step and the run's known proven agent roles. */
function parentIdentity(steps: readonly SnapshotStep[] | undefined, agents: readonly string[]): Pick<TaskSnapshotTask, "displayTitle" | "agentName"> {
	const derived = publicRunIdentity(steps, MAX_LABEL_LENGTH);
	const agentName = derived.agentName ?? firstPublicAgentName(agents, MAX_LABEL_LENGTH);
	const roleList = agents.length > 1 ? firstSafeName(agents.join(", ")) : undefined;
	const displayTitle = derived.displayTitle ?? roleList ?? agentName;
	return {
		...(displayTitle ? { displayTitle } : {}),
		...(agentName ? { agentName } : {}),
	};
}

function attemptsFromSteps(steps: readonly SnapshotStep[] | undefined, mode: string | undefined): TaskSnapshotModelAttempt[] | undefined {
	if (mode === "workflow" || !steps?.length) return undefined;
	const attempts: TaskSnapshotModelAttempt[] = [];
	for (const step of steps) {
		attempts.push(...publicModelAttempts(step.modelAttempts) ?? []);
		if (attempts.length >= MAX_MODEL_ATTEMPTS) break;
	}
	return attempts.length > 0 ? attempts.slice(0, MAX_MODEL_ATTEMPTS) : undefined;
}

function stepIdentityFields(step: SnapshotStep, index: number): Pick<TaskSnapshotTask, "label" | "displayTitle" | "agentName" | "modelAttempts"> {
	const identity = publicRunIdentity([step], MAX_LABEL_LENGTH);
	const agentName = identity.agentName;
	const displayTitle = identity.displayTitle ?? `Step ${index + 1}`;
	const modelAttempts = publicModelAttempts(step.modelAttempts);
	return {
		label: firstPublicName([step.label, agentName], MAX_LABEL_LENGTH) ?? `step ${index + 1}`,
		displayTitle,
		...(agentName ? { agentName } : {}),
		...(modelAttempts ? { modelAttempts } : {}),
	};
}

function normalizeState(value: unknown): TaskSnapshotState | undefined {
	if (value === "pending") return "queued";
	if (value === "completed") return "complete";
	return (TASK_SNAPSHOT_STATES as readonly unknown[]).includes(value) ? value as TaskSnapshotState : undefined;
}

function isDirectory(candidate: string | undefined): boolean {
	if (!candidate) return false;
	try {
		return fs.statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

/** A top-level run is stoppable only when authoritative status proves it. */
function canStopStatus(status: AsyncStatus | undefined, sessionId: string): boolean {
	if (!status) return false;
	if (status.sessionId !== sessionId) return false;
	if (status.state !== "running") return false;
	if (status.mode === "workflow") return false;
	if (status.isNested === true || status.parentWorkflowRunId !== undefined) return false;
	return true;
}

function stepIdentity(step: SnapshotStep, index: number): string | undefined {
	const candidates = [step.workflowKey, step.runId, `step:${index}`];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.length > 0) return candidate;
	}
	return undefined;
}

function childTasks(
	parentRunId: string,
	sessionId: string,
	startedAt: number,
	runnerProcessInstanceId: string | undefined,
	mode: string | undefined,
	steps: readonly SnapshotStep[] | undefined,
): TaskEvidence[] {
	if (mode !== "workflow" || !steps?.length) return [];
	const children: TaskEvidence[] = [];
	steps.forEach((step, index) => {
		const state = normalizeState(step.status);
		const childId = stepIdentity(step, index);
		if (!state || !childId) return;
		const runId = typeof step.runId === "string" && step.runId.length > 0 ? step.runId : parentRunId;
		children.push({
			startedAt,
			task: {
				runId,
				attemptId: deliveryAttemptId(sessionId, `${parentRunId}#${childId}`, startedAt, runnerProcessInstanceId),
				kind: "step",
				state,
				...stepIdentityFields(step, index),
				canInspect: true,
				canStop: false,
				parentId: parentRunId,
				childId,
			},
		});
	});
	return children;
}

function taskFromStatus(status: AsyncStatus, sessionId: string): TaskEvidence[] {
	const runId = status.runId;
	if (typeof runId !== "string" || runId.length === 0) return [];
	const state = normalizeState(status.state);
	if (!state) return [];
	const startedAt = typeof status.startedAt === "number" && Number.isFinite(status.startedAt) ? status.startedAt : 0;
	const mode = status.mode;
	const runningStep = status.steps?.find((step) => step.status === "running");
	const firstStep = status.steps?.[0];
	const agents = uniqueNames(status.steps?.map((step) => step.agent), firstSafeAgentRole);
	const identity = parentIdentity(status.steps, agents);
	const label = firstPublicName([
		runningStep?.agent,
		firstStep?.agent,
		runningStep?.label,
		firstStep?.label,
	], MAX_LABEL_LENGTH) ?? runId;
	const modelAttempts = attemptsFromSteps(status.steps, mode);
	const parent: TaskEvidence = {
		startedAt,
		task: {
			runId,
			attemptId: deliveryAttemptId(sessionId, runId, startedAt, status.runnerProcessInstanceId),
			kind: mode === "workflow" ? "workflow" : "subagent",
			state,
			label,
			...identity,
			...(modelAttempts ? { modelAttempts } : {}),
			canInspect: true,
			canStop: canStopStatus(status, sessionId),
			...(typeof status.toolCallId === "string" && status.toolCallId.length > 0 ? { toolCallId: status.toolCallId } : {}),
		},
	};
	return [parent, ...childTasks(runId, sessionId, startedAt, status.runnerProcessInstanceId, mode, status.steps)];
}

function taskFromJob(job: AsyncJobState, sessionId: string): TaskEvidence[] {
	const runId = job.asyncId;
	if (typeof runId !== "string" || runId.length === 0) return [];
	const state = normalizeState(job.status);
	if (!state) return [];
	const startedAt = typeof job.startedAt === "number" && Number.isFinite(job.startedAt) ? job.startedAt : 0;
	const agents = uniqueNames(job.agents, firstSafeName);
	const roles = uniqueNames(job.agents, firstSafeAgentRole);
	const identity = parentIdentity(job.steps, roles);
	const agentLabel = agents.length > 0 ? agents.join(", ") : undefined;
	const label = firstPublicName([agentLabel], MAX_LABEL_LENGTH) ?? runId;
	const modelAttempts = attemptsFromSteps(job.steps, job.mode);
	const parent: TaskEvidence = {
		startedAt,
		task: {
			runId,
			attemptId: deliveryAttemptId(sessionId, runId, startedAt, job.runnerProcessInstanceId),
			kind: job.mode === "workflow" ? "workflow" : "subagent",
			state,
			label,
			...(identity.displayTitle ? { displayTitle: identity.displayTitle } : {}),
			...(identity.agentName ? { agentName: identity.agentName } : {}),
			...(modelAttempts ? { modelAttempts } : {}),
			canInspect: isDirectory(job.asyncDir),
			// Without the authoritative status file this runtime cannot prove the
			// run is a stoppable top-level task.
			canStop: false,
			...(typeof job.toolCallId === "string" && job.toolCallId.length > 0 ? { toolCallId: job.toolCallId } : {}),
		},
	};
	return [parent, ...childTasks(runId, sessionId, startedAt, job.runnerProcessInstanceId, job.mode, job.steps)];
}

function readResultOnlyTask(
	resultsDir: string,
	sessionId: string,
	runId: string,
	resultPath: string,
): TaskEvidence | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	if (record.sessionId !== undefined && record.sessionId !== sessionId) return undefined;
	if (typeof record.runId === "string" && record.runId !== runId) return undefined;
	const state = normalizeState(record.state) ?? (record.success === true ? "complete" : record.success === false ? "failed" : undefined);
	if (!state) return undefined;
	const rawStart = typeof record.startedAt === "number" && Number.isFinite(record.startedAt)
		? record.startedAt
		: typeof record.timestamp === "number" && Number.isFinite(record.timestamp)
			&& typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
			? record.timestamp - record.durationMs
			: undefined;
	const startedAt = rawStart ?? 0;
	const results = Array.isArray(record.results)
		? record.results.filter((result): result is Record<string, unknown> => Boolean(result) && typeof result === "object" && !Array.isArray(result))
		: [];
	const firstResult = results[0];
	const roleIdentity = publicRunIdentity(results, MAX_LABEL_LENGTH);
	const agentName = firstPublicAgentName([firstResult?.agent, record.agent], MAX_LABEL_LENGTH) ?? roleIdentity.agentName;
	const displayTitle = firstPublicName([record.displayTitle], MAX_LABEL_LENGTH)
		?? firstPublicAgentName([record.label], MAX_LABEL_LENGTH)
		?? firstPublicName([firstResult?.displayTitle], MAX_LABEL_LENGTH)
		?? firstPublicAgentName([firstResult?.label], MAX_LABEL_LENGTH)
		?? roleIdentity.displayTitle
		?? agentName;
	const attempts: TaskSnapshotModelAttempt[] = [];
	// A result-only workflow has no synthesized step tasks, so the parent is the
	// only carrier of per-attempt evidence; live workflow parents leave it to steps.
	for (const result of results) {
		attempts.push(...publicModelAttempts(result.modelAttempts) ?? []);
		if (attempts.length >= MAX_MODEL_ATTEMPTS) break;
	}
	const modelAttempts = attempts.length > 0 ? attempts.slice(0, MAX_MODEL_ATTEMPTS) : undefined;
	return {
		startedAt,
		task: {
			runId,
			attemptId: deliveryAttemptId(sessionId, runId, rawStart, record.runnerProcessInstanceId),
			kind: record.mode === "workflow" ? "workflow" : "subagent",
			state,
			label: firstSafeName(record.agent) ?? firstPublicAgentName([firstResult?.agent], MAX_LABEL_LENGTH) ?? runId,
			...(displayTitle ? { displayTitle } : {}),
			...(agentName ? { agentName } : {}),
			...(modelAttempts ? { modelAttempts } : {}),
			canInspect: true,
			canStop: false,
		},
	};
}

function resolveExplicitTask(
	deps: TaskSnapshotDeps,
	id: string,
): TaskEvidence[] | TaskSnapshotError {
	if (typeof id !== "string" || id.length === 0 || id.length > 256 || id.trim() !== id) {
		return new TaskSnapshotError("invalid_params", "Snapshot id must be a non-empty run id without surrounding whitespace.");
	}
	let location;
	try {
		location = resolveAsyncRunLocation({ id }, deps.asyncDirRoot, deps.resultsDir);
	} catch (error) {
		return new TaskSnapshotError("not_found", error instanceof Error ? error.message : String(error));
	}
	if (location.asyncDir) {
		const status = readStatus(location.asyncDir);
		if (!status) return new TaskSnapshotError("not_found", `Async run '${id}' has no readable status in the current session.`);
		if (status.sessionId !== deps.sessionId) {
			return new TaskSnapshotError("not_found", `Async run '${id}' was not found in the current session.`);
		}
		if (hasRunnerConflict(status, deps.state)) {
			return new TaskSnapshotError("not_found", "A run-only lookup cannot identify a unique runner.");
		}
		return taskFromStatus(status, deps.sessionId);
	}
	if (location.resultPath) {
		const runId = location.resolvedId ?? id;
		const task = readResultOnlyTask(deps.resultsDir, deps.sessionId, runId, location.resultPath);
		if (task) return [task];
		return new TaskSnapshotError("not_found", `Async run '${id}' was not found in the current session.`);
	}
	return new TaskSnapshotError("not_found", `Async run '${id}' was not found in the current session.`);
}

export function snapshotSignature(tasks: readonly TaskSnapshotTask[], deliveries: readonly DeliveryRecord[]): string {
	return JSON.stringify({
		tasks: tasks.map((task) => [
			task.runId, task.attemptId, task.kind, task.state,
			task.parentId ?? "", task.childId ?? "", task.canInspect, task.canStop,
			task.label, task.displayTitle ?? "", task.agentName ?? "", task.modelAttempts ?? [],
		]),
		deliveries: deliveries.map((delivery) => [
			delivery.deliveryId, delivery.phase, delivery.owner, delivery.revision, delivery.receiptId ?? "",
		]),
	});
}

function collectTaskEvidence(deps: TaskSnapshotDeps, explicitId: string | undefined): { evidence: TaskEvidence[]; complete: boolean } {
	if (explicitId !== undefined) {
		const resolved = resolveExplicitTask(deps, explicitId);
		if (resolved instanceof TaskSnapshotError) throw resolved;
		return { evidence: resolved, complete: true };
	}

	let complete = true;
	const byRunId = new Map<string, TaskEvidence[]>();

	const sessionId = deps.sessionId;
	const memoryJobs = deps.state?.asyncJobs;
	if (memoryJobs) {
		for (const job of memoryJobs.values()) {
			if (job.sessionId !== undefined && job.sessionId !== sessionId) continue;
			for (const item of taskFromJob(job, sessionId)) {
				byRunId.set(`${item.task.runId}\0${item.task.childId ?? ""}`, [item]);
			}
		}
	}

	let markers: string[] = [];
	try {
		markers = readActiveRunIndex(deps.asyncDirRoot) ?? [];
	} catch {
		complete = false;
	}
	if (markers.length > MAX_ACTIVE_MARKERS) {
		markers = markers.slice(0, MAX_ACTIVE_MARKERS);
		complete = false;
	}
	for (const marker of markers) {
		if (marker.includes(path.sep) || marker === "." || marker === "..") {
			complete = false;
			continue;
		}
		const asyncDir = path.join(deps.asyncDirRoot, marker);
		let status: AsyncStatus | null;
		try {
			status = readStatus(asyncDir);
		} catch {
			status = null;
		}
		if (!status) {
			// An active marker without a readable status is missing evidence, not a
			// terminal state.
			complete = false;
			continue;
		}
		if (status.sessionId !== sessionId) continue;
		const conflict = hasRunnerConflict(status, deps.state);
		if (conflict) complete = false;
		for (const item of taskFromStatus(status, sessionId)) {
			const key = `${item.task.runId}\0${item.task.childId ?? ""}`;
			// Stop and inspect take a run id only. Contradictory generations cannot share these controls.
			const rows = conflict ? [...(byRunId.get(key) ?? []), item] : [item];
			if (conflict) for (const row of rows) {
				row.task.canStop = false;
				row.task.canInspect = false;
			}
			byRunId.set(key, rows);
		}
	}

	const evidence = [...byRunId.values()].flat();
	return { evidence, complete };
}

const STATE_RANK: Record<TaskSnapshotState, number> = {
	running: 0,
	queued: 1,
	paused: 2,
	complete: 3,
	failed: 4,
	stopped: 5,
	rejected: 6,
};

function orderEvidence(a: TaskEvidence, b: TaskEvidence): number {
	const byKind = (a.task.parentId === undefined ? 0 : 1) - (b.task.parentId === undefined ? 0 : 1);
	if (byKind !== 0) return byKind;
	const aRank = STATE_RANK[a.task.state];
	const bRank = STATE_RANK[b.task.state];
	if (aRank !== bRank) return aRank - bRank;
	if (a.startedAt !== b.startedAt) return b.startedAt - a.startedAt;
	return a.task.runId.localeCompare(b.task.runId) || (a.task.childId ?? "").localeCompare(b.task.childId ?? "");
}

/**
 * Build one snapshot. Throws TaskSnapshotError for an explicit id that this
 * session cannot resolve; everything else is reported through `complete`.
 */
export function buildTaskSnapshot(deps: TaskSnapshotDeps, options: { id?: string } = {}): TaskSnapshot {
	const explicitId = options.id;
	const { evidence, complete: evidenceComplete } = collectTaskEvidence(deps, explicitId);

	let complete = evidenceComplete;
	let deliveries = deps.deliveries?.records ?? [];
	let deliveriesComplete = deps.deliveries?.complete ?? true;
	if (explicitId !== undefined) {
		deliveries = deliveries.filter((delivery) => delivery.members.some((member) => member.runId === explicitId));
	}

	const maxTasks = Math.max(1, Math.min(TASK_SNAPSHOT_MAX_TASKS, deps.maxTasks ?? TASK_SNAPSHOT_MAX_TASKS));
	const ordered = evidence.sort(orderEvidence);
	if (ordered.length > maxTasks) complete = false;
	const tasks = ordered.slice(0, maxTasks).map((item) => item.task);

	const maxDeliveries = Math.max(1, Math.min(TASK_SNAPSHOT_MAX_DELIVERIES, deps.maxDeliveries ?? TASK_SNAPSHOT_MAX_DELIVERIES));
	if (deliveries.length > maxDeliveries) {
		deliveriesComplete = false;
		deliveries = deliveries.slice(0, maxDeliveries);
	}
	if (!deliveriesComplete) complete = false;

	return {
		sessionId: deps.sessionId,
		revision: deps.revision(snapshotSignature(tasks, deliveries)),
		complete,
		tasks,
		deliveries,
	};
}
