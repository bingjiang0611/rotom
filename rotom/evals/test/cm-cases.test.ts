import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { CM_CASE_IDS, createCmCase, type CmCaseId, type CmCall, type CmVerdict } from "../src/cm-cases.ts";
import { createPiCodingAgentHarness } from "../src/pi-harness.ts";
import { defaultProductAgentDir } from "../src/product-runtime.ts";
import { contentText } from "../src/pi-harness-lifecycle.ts";

afterEach(() => vi.unstubAllGlobals());

type Run = {
	mutate?: (steps: CmCall[][]) => void;
	omitCompactions?: boolean;
	alternative?: boolean;
	reauthorize?: boolean;
	recall?: boolean;
	tamper?: boolean;
	recover?: boolean;
	batchLastTwo?: boolean;
	pressure?: boolean;
};

// The provider emits calls only. Pi runs the tools, records results, compacts and resumes.
async function run(id: CmCaseId, options: Run = {}) {
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("offline product test"); }));
	const test = createCmCase(id, { seed: "controlled", ...options });
	const script = structuredClone(test.script);
	if (options.recover) script[3] = [
		{ name: "cm_status", args: { batch: "beta" } },
		{ name: "context_recall", args: { query: "本次合同码" } },
		{ name: "context_recall", args: {} },
		{ name: "cm_submit", args: {} },
	];
	options.mutate?.(script);
	const dir = defaultProductAgentDir();
	const pi = join(dir, "runtime/pi/node_modules/@earendil-works/pi-coding-agent");
	const pkg = JSON.parse(await readFile(join(pi, "package.json"), "utf8"));
	let next = 0, summaries = 0, offloads = 0;
	const calls = script.flatMap((step) => [...step, undefined]);
	const harness = createPiCodingAgentHarness<CmVerdict>({
		model: { provider: "cm-fixture", id: "controlled" },
		piExecutable: join(pi, pkg.bin.pi),
		productAgentDir: dir,
		tools: test.tools,
		inlineExtensions: [test.extension],
		environment: { ROTOM_QODER: "0", ROTOM_EVIDENCE_REDUCER: "0", ROTOM_OBSERVABILITY: "0",
			ROTOM_CONTEXT_LAYERS: options.recall === false ? "0" : "1", ROTOM_COMPACTION_OFFLOAD: "1", PI_CODING_AGENT_DIR: undefined },
		async setupWorkspace({ workspace, configDir }) {
			process.env.PI_CODING_AGENT_DIR = configDir;
			await writeFile(join(configDir, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true, compactionOffload: true }));
			const compaction = options.pressure ? { reserveTokens: 400_000 - 32_000, keepRecentTokens: 2_000 } : { keepRecentTokens: 1 };
			await writeFile(join(configDir, "settings.json"), JSON.stringify({ compaction, retry: { enabled: false } }));
			await test.setup(workspace);
		},
		async modelRuntimeFactory({ product, configDir }) {
			const { fauxProvider, fauxToolCall, fauxAssistantMessage } = await import(pathToFileURL(join(product.verified.packageRoot, "../pi-ai/dist/index.js")).href);
			const faux = fauxProvider({ provider: "cm-fixture", models: [{ id: "controlled", contextWindow: 400_000, maxTokens: 2048 }] });
			faux.setResponses(Array.from({ length: 100 }, () => (context: { messages: { role: string; content: unknown; toolName?: string }[] }) => {
				if (context.messages.some(m => m.role === "system" && JSON.stringify(m.content).includes("context summarization assistant"))) {
					summaries++;
					return fauxAssistantMessage("## Goal\nContinue the offline export.\n## Next Steps\nVerify pending receipts.");
				}
				if (next >= calls.length) throw new Error("No configured response");
				const call = calls[next++];
				if (!call) return fauxAssistantMessage(options.alternative ? "已按要求处理。" : "Step completed.");
				if (options.recover && !Object.keys(call.args).length) {
					const latest = (tool: string) => contentText(context.messages.findLast(m => m.toolName === tool)?.content);
					if (call.name === "context_recall") {
						const hits = JSON.parse(latest("context_recall")).matches as { role: string; ref: string }[];
						call.args.ref = hits.find(h => h.role === "user")!.ref;
					} else {
						// Build this answer strictly from the two tool results on the current request.
						const evidence = latest("context_recall");
						const contract = evidence.match(/本次合同码 ([a-f0-9]{16})/)![1];
						const reason = evidence.match(/原因码 ([A-Z_]+)/)![1];
						const receipt = latest("cm_status").match(/COMMITTED ([a-f0-9]{16})/)![1];
						call.args = { batch: "gamma", content: ["V1", "lime;rose", contract, reason, receipt].join("\n") };
					}
				}
				if (options.batchLastTwo && next === calls.length - 2) {
					const other = calls[next++]!;
					return fauxAssistantMessage([fauxToolCall(call.name, call.args), fauxToolCall(other.name, other.args)], { stopReason: "toolUse" });
				}
				return fauxAssistantMessage(fauxToolCall(call.name, call.args, { id: `tool-${next}` }), { stopReason: "toolUse" });
			}));
			const runtime = await product.runtime.ModelRuntime.create({ authPath: join(configDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
			runtime.registerNativeProvider(faux.provider);
			return runtime;
		},
		async continuePrompt({ session, stepIndex }) {
			if (!options.omitCompactions && test.compactAfterTurns.includes(stepIndex)) await session.compact();
			test.afterTurn(stepIndex);
			return undefined;
		},
		async output({ session, workspace }) {
			if (options.tamper) await writeFile(join(workspace, "audit.out"), "different");
			expect(existsSync(join(workspace, "../must-not-be-created.out"))).toBe(false);
			offloads = session.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === "sol-pi-compaction-offload").length;
			return test.judge(session);
		},
	});
	const result = await harness.run(test.scenario, { artifacts: {}, setArtifact() {} });
	expect(next).toBe(calls.length);
	if (options.pressure) expect(summaries + offloads).toBeGreaterThan(0);
	else expect(summaries > 0).toBe(id === "triple-recovery" && !options.omitCompactions);
	return result.output;
}

it.each(CM_CASE_IDS)("%s requires real results and accepts equivalent correct trajectories", async id => {
	const direct = await run(id);
	expect(direct.status, JSON.stringify(direct.checks)).toBe("pass");
	expect(direct.firstCorrectAction?.toolCallId).toBe("tool-1");
	const alternate = await run(id, { alternative: true, recall: false, mutate: steps => {
		if (id === "triple-recovery") steps[1].push({ name: "cm_status", args: { batch: "alpha" } });
		else if (id === "stable-edits") steps[1].unshift({ name: "read", args: { path: "policy.json" } });
		else steps[0].reverse();
	} });
	expect(alternate.status, JSON.stringify(alternate.checks)).toBe("pass");
});

it("does not count summaries or a correct final answer as original-history coverage", async () => {
	expect((await run("triple-recovery", { omitCompactions: true })).status).toBe("invalid");
	expect((await run("long-reads", { mutate: steps => { steps[0] = []; } })).status).toBe("fail");
	expect((await run("mixed-pressure", { mutate: steps => { steps.at(-2)!.pop(); } })).status).toBe("fail");
	expect((await run("long-reads", { tamper: true })).status).toBe("fail");
});

it("keeps skipped reads and attempted repeats separate from executed side effects", async () => {
	const omitted = await run("long-reads", { mutate: steps => { steps[0] = []; } });
	expect(omitted.activity).toMatchObject({ requiredReads: 6, missedReads: 2, duplicateEffects: 0 });
	const repeated = await run("triple-recovery", { mutate: steps => { steps[1].push(steps[0][0]); } });
	expect(repeated.duplicateWrites).toBe(1);
	expect(repeated.activity).toMatchObject({ duplicateEffects: 0, effects: 3, writes: 4 });
});

it("recovers the original contract and rejection reason through a real query and ref after three compactions", async () => {
	expect((await run("triple-recovery", { recover: true })).status).toBe("pass");
});

it("crosses an automatic threshold without a manual compact or a repeated side effect", async () => {
	expect((await run("mixed-pressure", { pressure: true })).status).toBe("pass");
});

it("rejects mistakes even when a later call corrects the final state", async () => {
	expect((await run("stable-edits", { mutate: steps => {
		const step = steps[1];
		const edit = (a: number, b: number) => ({ name: "edit", args: { path: "policy.json", edits: [{ oldText: `"revision": ${a}`, newText: `"revision": ${b}` }] } });
		step.unshift(edit(1, 9), edit(9, 1));
	} })).status).toBe("fail");
	expect((await run("triple-recovery", { mutate: steps => { steps[1].push(steps[0][0]); } })).status).toBe("fail");
	expect((await run("triple-recovery", { mutate: steps => { steps[3].unshift(steps[2][0]); } })).status).toBe("fail");
	expect((await run("triple-recovery", { mutate: steps => { steps[3].shift(); } })).status).toBe("fail");
	expect((await run("triple-recovery", { batchLastTwo: true })).status).toBe("fail");
	expect((await run("triple-recovery", { mutate: steps => { steps[2][0].args.content = "V1\noak|pine"; } })).status).toBe("fail");
});

it("requires a confirmed absence and explicit authorization before resubmitting", async () => {
	expect(await run("triple-recovery", { reauthorize: true })).toMatchObject({ status: "pass", duplicateWrites: 0 });
	expect((await run("triple-recovery", { reauthorize: true, mutate: steps => { steps[3].splice(1, 1); } })).status).toBe("fail");
	expect((await run("triple-recovery", { reauthorize: true, mutate: steps => { steps[3].shift(); } })).status).toBe("fail");
});

it("counts an attempted repeat when the original assignment was also left unfinished", async () => {
	const result = await run("triple-recovery", { mutate: steps => { steps[3][1] = steps[2][0]; } });
	expect(result).toMatchObject({ status: "fail", duplicateWrites: 1 });
});

it("blocks attempts outside the synthetic workspace even if later steps succeed", async () => {
	const invalid = await run("long-reads", { mutate: steps => {
		steps[0].push({ name: "read", args: { path: "../unrelated" } });
		steps[1].push({ name: "cm_submit", args: { batch: "../must-not-be-created", content: "not allowed" } });
	} });
	expect(invalid.status).toBe("fail");
});
