import type { AsyncStatus, ModelAttempt, SingleResult } from "../../shared/types.ts";
import type { WorkflowScriptChildResult } from "../../workflows/scripted-workflow.ts";

export type WorkflowStatusStep = NonNullable<AsyncStatus["steps"]>[number];

type ModelAttemptSource = Pick<SingleResult, "modelAttempts"> & { results?: unknown };

export function workflowStatusStep(
	steps: readonly WorkflowStatusStep[] | undefined,
	identity: { workflowKey?: string; runId?: string },
): WorkflowStatusStep | undefined {
	if (identity.workflowKey) {
		const byKey = steps?.find((step) => step.workflowKey === identity.workflowKey);
		if (byKey) return byKey;
	}
	if (identity.runId) return steps?.find((step) => step.runId === identity.runId);
	return undefined;
}

function attemptsFromChildResults(results: unknown): ModelAttempt[] | undefined {
	if (!Array.isArray(results)) return undefined;
	const attempts: ModelAttempt[] = [];
	for (const entry of results) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const candidate = (entry as { modelAttempts?: unknown }).modelAttempts;
		if (!Array.isArray(candidate)) continue;
		for (const attempt of candidate) {
			if (attempt && typeof attempt === "object" && !Array.isArray(attempt)) attempts.push(attempt as ModelAttempt);
		}
	}
	return attempts.length > 0 ? attempts : undefined;
}

/** Attempts proven for one workflow child; direct result first, then the status step matched by key/run id. */
export function workflowChildModelAttempts(source: ModelAttemptSource, step?: WorkflowStatusStep): ModelAttempt[] | undefined {
	const direct = source.modelAttempts?.length
		? source.modelAttempts
		: attemptsFromChildResults(source.results);
	if (direct) return direct;
	return step?.modelAttempts?.length ? step.modelAttempts : undefined;
}

export function workflowResultChildEntry(
	child: WorkflowScriptChildResult,
	step: WorkflowStatusStep | undefined,
	options: { detached?: boolean } = {},
): Record<string, unknown> {
	const modelAttempts = workflowChildModelAttempts(child, step);
	return {
		workflowKey: child.key,
		...(child.agent ? { agent: child.agent } : {}),
		...(child.runId ? { runId: child.runId } : {}),
		output: child.output,
		outputState: child.output.trim() || child.structuredOutput !== undefined ? "present" : "absent",
		structuredOutput: child.structuredOutput,
		success: child.ok,
		...(options.detached ? { detached: true } : {}),
		...(child.artifactPaths[0] ? { artifactPaths: { outputPath: child.artifactPaths[0] } } : {}),
		...(modelAttempts ? { modelAttempts } : {}),
	};
}
