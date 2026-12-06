import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describe } from "vitest";
import { describeEval } from "vitest-evals";
import type { JsonValue } from "vitest-evals/harness";
import { continuationJudge } from "../src/continuation-judge.ts";
import {
	continuationCases,
	selectContinuationCases,
	type ContinuationCase,
	type ContinuationOutput,
	type ToolCallRecord,
} from "../src/continuation-cases.ts";
import { assertFixtureTool, type FileFixture } from "../src/fixture-tools.ts";
import { executionPolicy } from "../src/continuation-policy.ts";
import {
	createPiCodingAgentHarness,
	type PiCodingAgentOutputContext,
	type PiCodingAgentScenario,
	type PiEvalWorkspaceContext,
} from "../src/pi-harness.ts";
import { evalHarnessTable } from "../src/vitest-evals/harness-table.ts";

/**
 * Behavioural A/B: the same workspace and tool allowlist, only the loaded
 * product differs. Each case gives the agent real work and judges the tool
 * calls, published files and final reply, so a passing score means the run
 * actually behaved, not that it knew the rule.
 *
 * Gated like the other behavioural suites: `ROTOM_EVAL_CONTINUATION=1`
 * plus provider, model and a baseline product. Nothing here touches real
 * sessions.
 */
const enabled = process.env.ROTOM_EVAL_CONTINUATION === "1";
const provider = process.env.ROTOM_EVAL_PROVIDER?.trim();
const model = process.env.ROTOM_EVAL_MODEL?.trim();
const baselineProduct = process.env.ROTOM_EVAL_BASELINE_PRODUCT?.trim();
const candidateProduct = process.env.ROTOM_EVAL_CANDIDATE_PRODUCT?.trim() || resolve(import.meta.dirname, "../..");
const repetitions = Number(process.env.ROTOM_EVAL_CONTINUATION_REPEATS ?? "1");
const selected = process.env.ROTOM_EVAL_CONTINUATION_CASE?.trim();
if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 5) throw new Error("ROTOM_EVAL_CONTINUATION_REPEATS must be an integer from 1 to 5.");
if (selected && !continuationCases.some((item) => item.id === selected)) throw new Error("Unknown ROTOM_EVAL_CONTINUATION_CASE.");

function toolCalls(messages: PiCodingAgentOutputContext["session"]["messages"]): ToolCallRecord[] {
	const calls: ToolCallRecord[] = [];
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			calls.push({ name: part.name, args: (part.arguments ?? {}) as Record<string, unknown> });
		}
	}
	return calls;
}

async function readObserved(workspace: string, paths: string[]): Promise<Record<string, string>> {
	// A path ending in `/` reads every file under that directory, sorted by name,
	// so a case can inspect output whose file name is generated at run time.
	const entries = await Promise.all(paths.map(async (relativePath) => {
		try {
			if (relativePath.endsWith("/")) {
				const directory = join(workspace, relativePath);
				const names = (await readdir(directory)).sort();
				const bodies = await Promise.all(names.map((name) => readFile(join(directory, name), "utf8")));
				return [relativePath, bodies.join("\n---\n")] as const;
			}
			return [relativePath, await readFile(join(workspace, relativePath), "utf8")] as const;
		} catch { return [relativePath, ""] as const; }
	}));
	return Object.fromEntries(entries);
}


function toolFixture(caseDefinition: ContinuationCase): FileFixture {
	return {
		files: caseDefinition.fixture,
		editable: caseDefinition.editable,
		commands: caseDefinition.commands,
		generated: caseDefinition.observe.filter((path) => !(path in caseDefinition.fixture) && !path.endsWith("/")),
	};
}

async function writeFixture(caseDefinition: ContinuationCase, workspace: string): Promise<void> {
	for (const [relativePath, content] of Object.entries(caseDefinition.fixture)) {
		const path = join(workspace, relativePath);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content, "utf8");
	}
}

async function setupWorkspace({ input, workspace, configDir }: PiEvalWorkspaceContext): Promise<void> {
	const id = !Array.isArray(input) && typeof input === "object" ? input.id : undefined;
	const caseDefinition = continuationCases.find((item) => item.id === id);
	if (!caseDefinition) throw new Error(`Unknown behavioural case: ${String(id)}`);
	await writeFixture(caseDefinition, workspace);
	if (caseDefinition.settings) await writeFile(join(configDir, "settings.json"), `${JSON.stringify(caseDefinition.settings)}\n`, "utf8");
	// Cases run inside a Git worktree so the product's own hygiene rules see a
	// normal repository instead of an unversioned directory.
	const initialized = spawnSync("git", ["init", "--quiet"], { cwd: workspace, encoding: "utf8", timeout: 30_000 });
	if (initialized.status !== 0) throw new Error(`Failed to initialize eval Git repository: ${initialized.stderr}`);
}

function harness(name: string, productAgentDir: string, caseDefinition: ContinuationCase) {
	let snapshots: Record<string, string>[] = [];
	let callSnapshots: ToolCallRecord[][] = [];
	let successfulCalls: ToolCallRecord[] = [];
	const fixturePolicy = toolFixture(caseDefinition);
	return createPiCodingAgentHarness<ContinuationOutput & JsonValue>({
		name,
		model: { provider: provider!, id: model! },
		thinkingLevel: "low",
		tools: caseDefinition.tools,
		productAgentDir,
		inlineExtensions: [(pi) => {
			const admitted = new Map<string, ToolCallRecord>();
			pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${executionPolicy(caseDefinition)}` }));
			pi.on("tool_call", async (event, ctx) => {
				await assertFixtureTool(ctx.cwd, fixturePolicy, event.toolName, event.input);
				admitted.set(event.toolCallId, { name: event.toolName, args: event.input });
			});
			pi.on("tool_result", (event) => {
				const call = admitted.get(event.toolCallId);
				admitted.delete(event.toolCallId);
				if (call && !event.isError) successfulCalls.push(call);
			});
		}],
		async setupWorkspace(context) {
			snapshots = [];
			callSnapshots = [];
			successfulCalls = [];
			await setupWorkspace(context);
		},
		async continuePrompt({ session, stepIndex }) {
			const workspace = session.sessionManager.getCwd();
			snapshots.push(await readObserved(workspace, caseDefinition.observe));
			callSnapshots.push([...successfulCalls]);
			await caseDefinition.afterTurn?.(workspace, stepIndex);
			// A real compaction through the session's own model: the next turn must work from the summary.
			if (caseDefinition.compactAfterTurns?.includes(stepIndex)) {
				const before = session.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length;
				await session.compact();
				// The compaction is the case's premise, not the agent's behaviour: a run without it is
				// an invalid run (the pair is left out and the gate reads unknown), never a failure.
				if (session.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length <= before) {
					throw new Error("precondition: the forced compaction did not happen; this run is not scorable");
				}
			}
			return undefined;
		},
		async output({ input, workspace, response, session }) {
			const id = !Array.isArray(input) && typeof input === "object" ? input.id : undefined;
			const resolved = continuationCases.find((item) => item.id === id) ?? caseDefinition;
			const calls = toolCalls(session.messages);
			const responses = session.messages.flatMap((message) => message.role === "assistant" && message.stopReason === "stop"
				? [message.content.filter((part) => part.type === "text").map((part) => part.text).join("")]
				: []);
			return {
				caseId: resolved.id,
				response: response.length > 6_000 ? `${response.slice(0, 6_000)}…` : response,
				responses,
				snapshots: snapshots as unknown as JsonValue,
				callSnapshots: callSnapshots as unknown as JsonValue,
				calls: calls as unknown as JsonValue,
				files: (await readObserved(workspace, resolved.observe)) as unknown as JsonValue,
				compactions: session.sessionManager.getBranch().filter((entry) => entry.type === "compaction").length,
				toolCallCount: calls.length,
				// What the provider reported as the answering model on each reply, `unreported` where it
				// reported none, so the gate can tell apart runs served by different models.
				responseModels: [...new Set(session.messages.flatMap((message) => message.role === "assistant" ? [typeof message.responseModel === "string" && message.responseModel ? message.responseModel : "unreported"] : []))].sort(),
			} as ContinuationOutput & JsonValue;
		},
	});
}

if (!enabled || !provider || !model || !baselineProduct) {
	describe.skip("behavioural regression requires ROTOM_EVAL_CONTINUATION=1, provider, model, and ROTOM_EVAL_BASELINE_PRODUCT", () => {});
} else {
	const baselineProductPath = baselineProduct;
	const selectedCases = selectContinuationCases(selected);
	for (const caseDefinition of selectedCases) {
		// One user turn per prompt entry: several cases reproduce a failure that
		// only happens after earlier work in the same session.
		const scenario = { id: caseDefinition.id, steps: caseDefinition.prompts.map((content) => ({ type: "prompt" as const, content })) } satisfies PiCodingAgentScenario;
		const planned = evalHarnessTable(`Behavioural regression: ${caseDefinition.label}`, {
			baseline: harness("baseline", baselineProductPath, caseDefinition),
			candidate: harness("candidate", candidateProduct, caseDefinition),
			repetitions,
		});
		const rows = Array.from({ length: repetitions }, (_, index) => {
			const repeated = planned.filter(({ repetition }) => repetition === index + 1);
			return index % 2 === 0 ? repeated : [...repeated].reverse();
		}).flat();
		for (const row of rows) {
			describeEval(`${caseDefinition.label}: ${row.name} repetition ${String(row.repetition)}`, {
				harness: row.harness,
				judges: [continuationJudge(caseDefinition)],
				judgeThreshold: row.name === "candidate" ? 1 : null,
			}, (it) => {
				it(caseDefinition.label, async ({ run }) => { await run(scenario); });
			});
		}
	}
}
