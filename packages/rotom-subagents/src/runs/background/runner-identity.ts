import type { AsyncStatus, SubagentState } from "../../shared/types.ts";
import { deliveryAttemptId } from "./delivery-ledger.ts";

/** A legacy artifact can only describe another unmarked runner. */
export function matchesRunner(
	expected: { runId: string; sessionId?: string; runnerProcessInstanceId?: string },
	actual: { runId?: unknown; id?: unknown; sessionId?: unknown; runnerProcessInstanceId?: unknown },
): boolean {
	return (actual.runId === undefined || actual.runId === expected.runId)
		&& (actual.id === undefined || actual.id === expected.runId)
		&& (actual.sessionId === undefined || actual.sessionId === expected.sessionId)
		&& actual.runnerProcessInstanceId === expected.runnerProcessInstanceId;
}

export function hasRunnerConflict(status: AsyncStatus, state?: SubagentState): boolean {
	const job = state?.asyncJobs.get(status.runId);
	return !!job && !matchesRunner(status, job);
}

export function stopConflict(status: AsyncStatus, state: SubagentState | undefined, attemptId?: string): string | undefined {
	if (hasRunnerConflict(status, state)) return "Cannot stop an ambiguous runner.";
	if (attemptId !== undefined && (!status.sessionId || attemptId !== deliveryAttemptId(
		status.sessionId, status.runId, status.startedAt, status.runnerProcessInstanceId,
	))) return "Cannot stop a stale attempt.";
	return undefined;
}

export function sameStopTarget(initial: AsyncStatus, current: AsyncStatus): boolean {
	return matchesRunner(initial, current)
		&& initial.sessionId === current.sessionId && initial.runId === current.runId
		&& (initial.runnerProcessInstanceId !== undefined || (initial.startedAt === current.startedAt && initial.pid === current.pid));
}
