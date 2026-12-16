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
import { sanitizeDisplayText, truncateDisplayText } from "../../shared/display-text.ts";
import { readStatus } from "../../shared/utils.ts";
import type { AsyncJobState, AsyncStatus, SubagentState } from "../../shared/types.ts";
import { readActiveRunIndex } from "./active-run-index.ts";
import { resolveAsyncRunLocation } from "./async-resume.ts";
import { deliveryAttemptId, type DeliveryRecord } from "./delivery-ledger.ts";

export const TASK_SNAPSHOT_MAX_TASKS = 200;
export const TASK_SNAPSHOT_MAX_DELIVERIES = 50;
const MAX_LABEL_LENGTH = 160;
const MAX_ACTIVE_MARKERS = 512;

export const TASK_SNAPSHOT_STATES = ["queued", "running", "complete", "failed", "paused", "stopped", "rejected"] as const;
export type TaskSnapshotState = typeof TASK_SNAPSHOT_STATES[number];
export type TaskSnapshotKind = "subagent" | "workflow" | "step";

export interface TaskSnapshotTask {
	runId: string;
	attemptId: string;
	kind: TaskSnapshotKind;
	state: TaskSnapshotState;
	label: string;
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

function publicLabel(value: string | undefined, fallback: string): string {
	const raw = (value ?? "").slice(0, MAX_LABEL_LENGTH * 4);
	const normalized = sanitizeDisplayText(raw);
	return normalized ? truncateDisplayText(normalized, MAX_LABEL_LENGTH) : fallback;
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

function stepIdentity(step: NonNullable<AsyncStatus["steps"]>[number], index: number): string | undefined {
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
	mode: string | undefined,
	steps: NonNullable<AsyncStatus["steps"]> | undefined,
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
				attemptId: deliveryAttemptId(sessionId, `${parentRunId}#${childId}`, startedAt),
				kind: "step",
				state,
				label: publicLabel(step.label ?? step.description ?? step.agent, `step ${index + 1}`),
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
	const parent: TaskEvidence = {
		startedAt,
		task: {
			runId,
			attemptId: deliveryAttemptId(sessionId, runId, startedAt),
			kind: mode === "workflow" ? "workflow" : "subagent",
			state,
			label: publicLabel(
				status.steps?.find((step) => step.status === "running")?.description
					?? status.steps?.[0]?.description
					?? status.steps?.find((step) => step.status === "running")?.agent
					?? status.steps?.[0]?.agent,
				runId,
			),
			canInspect: true,
			canStop: canStopStatus(status, sessionId),
			...(typeof status.toolCallId === "string" && status.toolCallId.length > 0 ? { toolCallId: status.toolCallId } : {}),
		},
	};
	return [parent, ...childTasks(runId, sessionId, startedAt, mode, status.steps)];
}

function taskFromJob(job: AsyncJobState, sessionId: string): TaskEvidence[] {
	const runId = job.asyncId;
	if (typeof runId !== "string" || runId.length === 0) return [];
	const state = normalizeState(job.status);
	if (!state) return [];
	const startedAt = typeof job.startedAt === "number" && Number.isFinite(job.startedAt) ? job.startedAt : 0;
	const agents = job.agents?.filter((agent) => typeof agent === "string" && agent.length > 0) ?? [];
	const parent: TaskEvidence = {
		startedAt,
		task: {
			runId,
			attemptId: deliveryAttemptId(sessionId, runId, startedAt),
			kind: job.mode === "workflow" ? "workflow" : "subagent",
			state,
			label: publicLabel(job.description ?? (agents.length > 0 ? agents.join(", ") : undefined), runId),
			canInspect: isDirectory(job.asyncDir),
			// Without the authoritative status file this runtime cannot prove the
			// run is a stoppable top-level task.
			canStop: false,
			...(typeof job.toolCallId === "string" && job.toolCallId.length > 0 ? { toolCallId: job.toolCallId } : {}),
		},
	};
	const steps = job.steps as NonNullable<AsyncStatus["steps"]> | undefined;
	return [parent, ...childTasks(runId, sessionId, startedAt, job.mode, steps)];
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
	const startedAt = typeof record.startedAt === "number" && Number.isFinite(record.startedAt) ? record.startedAt : 0;
	return {
		startedAt,
		task: {
			runId,
			attemptId: deliveryAttemptId(sessionId, runId, startedAt),
			kind: record.mode === "workflow" ? "workflow" : "subagent",
			state,
			label: publicLabel(typeof record.agent === "string" ? record.agent : undefined, runId),
			canInspect: true,
			canStop: false,
		},
	};
}

function resolveExplicitTask(
	deps: Required<Pick<TaskSnapshotDeps, "resultsDir">> & Pick<TaskSnapshotDeps, "asyncDirRoot" | "sessionId">,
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
		for (const item of taskFromStatus(status, sessionId)) {
			byRunId.set(`${item.task.runId}\0${item.task.childId ?? ""}`, [item]);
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
