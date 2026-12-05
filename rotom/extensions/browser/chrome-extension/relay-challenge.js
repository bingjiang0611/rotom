// Challenge probes: one bounded page read that says whether a document change left a bot
// shield behind, and what the caller must do next. Page text never leaves the tab.
import { challengeFactsV1, challengeRecordV1, classifyChallengeV1, sanitizeChallengeWaitMsV1, waitForChallengeClearanceV1 } from "./challenge-detect.js";
import { operationChrome } from "./operation-chrome.js";
import { relayOperationDeadlineMs, valueWithinRelayDeadline } from "./relay-deadline.js";
import { CHALLENGE_PROBE_WAIT_MS } from "./relay-limits.js";
import { boundedText, delay, record } from "./relay-shared.js";

/** One bounded page read; `undefined` means "could not read", never "no challenge". */
export async function challengeFactsWithinV1(item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId: item.tabId }, "Runtime.evaluate", {
		expression: `(${challengeFactsV1.toString()})()`,
		returnByValue: true,
	}), CHALLENGE_PROBE_WAIT_MS);
	const value = evaluated.ok ? evaluated.value?.result?.value : undefined;
	return record(value) ? value : undefined;
}

function challengeVerdictFromFactsV1(facts) {
	if (!record(facts)) return { kind: "unknown" };
	return classifyChallengeV1({ url: facts.url, title: facts.title, text: facts.text, resources: facts.resources });
}

/** Final URL/title of the probe, bounded; never the page text. */
export function challengeLocationV1(facts) {
	if (!record(facts)) return {};
	return { url: boundedText(typeof facts.url === "string" ? facts.url : "", 2_048), title: boundedText(typeof facts.title === "string" ? facts.title : "", 256) };
}

/**
 * One-shot probe for an interaction.
 *
 * A click has already spent most of its 6 s deadline, so waiting for a shield here would
 * turn the report into a timeout. The caller gets the verdict and the state (`pending`) and
 * decides whether to keep reading or ask a human.
 */
export async function challengeProbeOnlyV1(item, assertOperation) {
	const facts = await challengeFactsWithinV1(item, assertOperation);
	const verdict = challengeVerdictFromFactsV1(facts);
	if (verdict.kind === "unknown" || verdict.kind === "none") return undefined;
	const status = verdict.kind === "interactive" ? "needs-human" : verdict.kind === "block" ? "blocked" : "pending";
	return challengeRecordV1(verdict, { status, ...challengeLocationV1(facts) });
}

/**
 * Probe after a document change and say what the caller must do next.
 *
 * A self-clearing shield is waited out inside the remaining operation budget (never past
 * the deadline, never longer than the configured cap); an interactive widget stops the
 * operation and asks for a human; a hard block says retrying cannot help. The page text
 * never leaves the tab: only the provider, the reason and the final URL/title do.
 */
export async function challengeAfterDocumentChangeV1(item, payload, operation, startedAt, assertOperation) {
	const waitBudget = sanitizeChallengeWaitMsV1(payload.challengeWaitMs);
	if (waitBudget === undefined) throw new Error("challenge wait budget invalid");
	const facts = await challengeFactsWithinV1(item, assertOperation);
	const verdict = challengeVerdictFromFactsV1(facts);
	if (verdict.kind === "unknown" || verdict.kind === "none") return undefined;
	if (verdict.kind !== "non-interactive") {
		return challengeRecordV1(verdict, { status: verdict.kind === "interactive" ? "needs-human" : "blocked", ...challengeLocationV1(facts) });
	}
	// The operation deadline still owns the budget: waiting into it would turn a reported
	// challenge into a timeout, which is the one outcome this probe exists to avoid.
	const remaining = relayOperationDeadlineMs(operation, payload) - (Date.now() - startedAt) - 2_000;
	const budget = Math.max(0, Math.min(waitBudget, remaining));
	const waited = await waitForChallengeClearanceV1({
		probe: () => challengeFactsWithinV1(item, assertOperation),
		sleep: (ms) => delay(ms),
		now: () => Date.now(),
		budgetMs: budget,
		classify: challengeVerdictFromFactsV1,
	});
	const settledFacts = await challengeFactsWithinV1(item, assertOperation);
	const settled = challengeVerdictFromFactsV1(settledFacts);
	if (settled.kind === "none") return challengeRecordV1(verdict, { status: "cleared", waitedMs: waited.elapsedMs, ...challengeLocationV1(settledFacts) });
	if (settled.kind === "interactive" || settled.kind === "block") {
		return challengeRecordV1(settled, { status: settled.kind === "interactive" ? "needs-human" : "blocked", waitedMs: waited.elapsedMs, ...challengeLocationV1(settledFacts) });
	}
	return challengeRecordV1(verdict, { status: "pending", waitedMs: waited.elapsedMs, ...challengeLocationV1(settledFacts) });
}
