import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Details, SubagentState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { deliverStopRequest } from "../background/control-channel.ts";
import { sameStopTarget, stopConflict } from "../background/runner-identity.ts";
import { reconcileAsyncRun } from "../background/stale-run-reconciler.ts";

function getAsyncStopTarget(
	state: SubagentState,
	runId: string | undefined,
	location?: { asyncDir: string | null; resolvedId?: string },
): { asyncId: string; asyncDir: string } | undefined {
	if (location?.asyncDir) {
		return {
			asyncId: location.resolvedId ?? runId ?? path.basename(location.asyncDir),
			asyncDir: location.asyncDir,
		};
	}
	if (!runId) return undefined;
	const direct = state.asyncJobs.get(runId);
	return direct ? { asyncId: direct.asyncId, asyncDir: direct.asyncDir } : undefined;
}

export function stopAsyncRun(
	state: SubagentState,
	runId: string | undefined,
	kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean,
	location?: { asyncDir: string | null; resolvedId?: string },
	attemptId?: string,
): AgentToolResult<Details> | null {
	const target = getAsyncStopTarget(state, runId, location);
	if (!target) return null;
	const fail = (text: string): AgentToolResult<Details> => ({
		content: [{ type: "text", text }], isError: true, details: { mode: "management", results: [] },
	});
	try {
		const initial = readStatus(target.asyncDir);
		if (!initial || initial.runId !== target.asyncId || !state.currentSessionId || initial.sessionId !== state.currentSessionId) {
			return fail(`Async run '${target.asyncId}' was not found in the active session.`);
		}
		const conflict = stopConflict(initial, state, attemptId);
		if (conflict) return fail(conflict);
		const status = reconcileAsyncRun(target.asyncDir, { kill }).status;
		if (!status || !sameStopTarget(initial, status) || stopConflict(status, state, attemptId)) {
			return fail("Runner changed while resolving the stop request.");
		}
		if (status.state !== "running" && status.state !== "queued") {
			return fail(`No running or queued async run was found for '${runId ?? "current"}'.`);
		}
		deliverStopRequest({ asyncDir: target.asyncDir, expectedStatus: status, pid: status.pid, kill, source: "stop-action" });
		const tracked = state.asyncJobs.get(target.asyncId);
		if (tracked) {
			tracked.activityState = undefined;
			tracked.updatedAt = Date.now();
		}
		return {
			content: [{ type: "text", text: `Stop requested for async run ${target.asyncId}.` }],
			details: { mode: "management", results: [] },
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return fail(`Failed to stop async run ${target.asyncId}: ${message}`);
	}
}
