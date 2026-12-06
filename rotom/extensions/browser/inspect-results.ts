// Turning a relay observation into a tool page: one place decides what the model is told
// about pagination and about the two claims that ride along (challenge and aftermath).
//
// Extracted from the inspect executor so that file stays a dispatch table: every read path
// (open, claim, switch, navigate, interact aftermath...) must answer these questions the same
// way, and having one factory makes that visible.
import { browserResult } from "./tool-results.ts";
import { dialogBlockingV1, sanitizeBrowserObservationV1, sanitizeBrowserChallengeV1 } from "./browser-relay-sanitize.ts";
import { sanitizeBrowserAftermathV1 } from "./browser-relay-sanitize-action.ts";
import type { BrowserObservationV1 } from "./browser-relay-sanitize.ts";

export interface SnapshotResultDepsV1 {
	/** Owner check; every result is a claim about a tab this agent still owns. */
	assertOwner(): void;
	/** Pagination baseline: a paged read means the next interaction needs a full readback. */
	clearBaselines(): void;
	makeSnapshotPage(fresh: BrowserObservationV1 | undefined, limit: number, cursor?: string): Record<string, unknown>;
}

export function makeSnapshotResultV1(deps: SnapshotResultDepsV1) {
	return (value: unknown, limit: number, cursor?: string, challenge?: ReturnType<typeof sanitizeBrowserChallengeV1>, aftermath?: ReturnType<typeof sanitizeBrowserAftermathV1>) => {
		deps.assertOwner();
		const blocked = dialogBlockingV1(value);
		if (blocked)
			return browserResult(blocked);
		// Explicit reads can be paginated; never assume their omitted pages
		// reached the model. Start the next interaction with a full readback.
		deps.clearBaselines();
		// `undefined` is the cursor continuation: no fresh observation by design.
		const page = deps.makeSnapshotPage(value === undefined ? undefined : sanitizeBrowserObservationV1(value), limit, cursor);
		return browserResult({ ...page, ...(challenge === undefined ? {} : { challenge }), ...(aftermath === undefined ? {} : { aftermath }) });
	};
}

export interface ReadOutcomeV1 {
	blocked?: Record<string, unknown>;
	observation?: BrowserObservationV1;
	challenge?: ReturnType<typeof sanitizeBrowserChallengeV1>;
	aftermath?: ReturnType<typeof sanitizeBrowserAftermathV1>;
}

/**
 * A suspended tab refuses before dispatching, so a refusal can arrive in place of any
 * observation. Narrowing here keeps every caller honest: it either gets a validated
 * observation or the structured refusal, never a schema error.
 */
export function readOutcomeV1(value: unknown): ReadOutcomeV1 {
	const blocked = dialogBlockingV1(value);
	if (blocked !== undefined)
		return { blocked: blocked as Record<string, unknown> };
	// A challenge report rides on the same response; it is a separate claim about the
	// page and is validated on its own so a malformed one cannot hide the observation.
	return {
		observation: sanitizeBrowserObservationV1(value),
		challenge: sanitizeBrowserChallengeV1(value !== null && typeof value === "object" ? (value as Record<string, unknown>).challenge : undefined),
		aftermath: sanitizeBrowserAftermathV1(value !== null && typeof value === "object" ? (value as Record<string, unknown>).aftermath : undefined),
	};
}