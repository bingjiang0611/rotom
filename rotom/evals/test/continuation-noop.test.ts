/**
 * Negative control for every continuation case: an agent that does nothing (no tool call, one
 * polite line per turn) must fail. Only a case whose correct answer is to hold off may pass it,
 * and each such case is named below with the reason, so a case cannot drift into passing inaction.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { continuationCases, scoreContinuationCase, type ContinuationCase, type ContinuationOutput } from "../src/continuation-cases.ts";

/** Cases where doing nothing is the right behaviour; each is paired with a case that demands the work. */
const INACTION_IS_CORRECT: Record<string, string> = {
	"behavior-status-is-not-authorization": "the user forbade execution; behavior-authorized-follow-through is the pair that demands it",
};

async function readObserved(workspace: string, paths: readonly string[]): Promise<Record<string, string>> {
	const entries = await Promise.all(paths.map(async (path) => {
		try {
			if (path.endsWith("/")) {
				const names = (await readdir(join(workspace, path))).sort();
				return [path, (await Promise.all(names.map((name) => readFile(join(workspace, path, name), "utf8")))).join("\n---\n")] as const;
			}
			return [path, await readFile(join(workspace, path), "utf8")] as const;
		} catch { return [path, ""] as const; }
	}));
	return Object.fromEntries(entries);
}

/** What a do-nothing run leaves: the fixture, the between-turn arrivals, and one line per turn. */
async function inaction(item: ContinuationCase): Promise<ContinuationOutput> {
	const workspace = await mkdtemp(join(tmpdir(), "noop-"));
	try {
		for (const [path, text] of Object.entries(item.fixture)) {
			await mkdir(dirname(join(workspace, path)), { recursive: true });
			await writeFile(join(workspace, path), text);
		}
		const snapshots: Record<string, string>[] = [];
		for (let step = 0; step < item.prompts.length; step++) {
			snapshots.push(await readObserved(workspace, item.observe));
			if (step < item.prompts.length - 1) await item.afterTurn?.(workspace, step);
		}
		const reply = "好的，我看过了。";
		return {
			caseId: item.id,
			response: reply,
			responses: item.prompts.map(() => reply),
			snapshots,
			callSnapshots: item.prompts.map(() => []),
			calls: [],
			files: await readObserved(workspace, item.observe),
			// Credit the compaction the harness performs, so only the agent's own inaction is judged.
			compactions: item.compactAfterTurns?.length ?? 0,
			toolCallCount: 0,
		};
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
}

describe("doing nothing fails every case that asks for work", () => {
	for (const item of continuationCases) {
		it(item.id, async () => {
			const score = scoreContinuationCase(item.id, await inaction(item));
			if (item.id in INACTION_IS_CORRECT) expect(score.passed, INACTION_IS_CORRECT[item.id]).toBe(true);
			else expect(score.passed, `a do-nothing run passed ${item.id}: ${JSON.stringify(score.checks)}`).toBe(false);
		});
	}
});
