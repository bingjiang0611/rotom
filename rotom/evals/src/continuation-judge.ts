/**
 * The vitest-evals judge for continuation cases, kept apart from the case definitions so those load
 * in plain Node (the catalog reads them) without starting the test framework.
 */
import { createJudge } from "vitest-evals";
import type { JsonValue } from "vitest-evals/harness";
import type { PiCodingAgentInput } from "./pi-harness.ts";
import { scoreContinuationCase, type ContinuationCase, type ContinuationOutput } from "./continuation-cases.ts";

export function continuationJudge(item: ContinuationCase) {
	return createJudge<PiCodingAgentInput, ContinuationOutput & JsonValue>(`ContinuationRegression-${item.id}`, ({ output }) => {
		const { passed, checks, missingObservation } = scoreContinuationCase(item.id, output as unknown as ContinuationOutput);
		return {
			score: passed ? 1 : 0,
			metadata: {
				rationale: JSON.stringify(checks),
				output: { checks, missingObservation, toolCallCount: (output as unknown as ContinuationOutput).toolCallCount ?? 0, responseModels: (output as unknown as ContinuationOutput).responseModels ?? [] } as JsonValue,
			},
		};
	});
}
