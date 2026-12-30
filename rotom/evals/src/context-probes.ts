/** Opt-in, one product session. These are mechanism checks, never timings for the matched matrix. */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CmMetrics } from "./cm-metrics.ts";
import { parseReplay } from "./cm-replay.ts";
import { instrumentCmRuntime } from "./cm-transport.ts";
import { preflightGate } from "./loop/gate-preflight.ts";
import { createPiCodingAgentHarness } from "./pi-harness.ts";
import { contentText } from "./pi-harness-lifecycle.ts";

type Kind = "threshold" | "overflow" | "lookup";
export type ProbeEvidence = {
	loads: number; natural: number; overflow: number; manual: number; requestRejected: boolean; aboveWindow: boolean;
	source: boolean; answer: boolean; deferences: number; references: number; halted: number; wrongRoute: boolean;
};

export function probeOutcome(kind: Kind, r: ProbeEvidence) {
	if (r.wrongRoute) return "invalid";
	if (r.halted || r.loads > 1) return "fail";
	if (kind === "lookup") {
		if (r.manual !== 3) return "not-triggered";
		return r.references && r.source && r.answer && !r.loads ? "pass" : "fail";
	}
	if (kind === "threshold" && !r.natural) return "not-triggered";
	if (kind === "overflow" && !(r.overflow && (r.aboveWindow || r.requestRejected))) return "not-triggered";
	return r.loads === 1 && r.answer ? "pass" : "fail";
}

// The adapter, not the number of words or the local heuristic, determines the actual input tokens.
export function pressureBlock(words: number) {
	if (!Number.isSafeInteger(words) || words < 1 || words > 400000) throw new Error("Out of probe range");
	const alphabet = "abcdefghijklmnopqrstuvwxyz";
	const block = Array.from({ length: 997 }, (_, i) => " " + alphabet[(i * i + 7 * i + 1) % alphabet.length]).join("");
	const body = block.repeat(Math.ceil(words / 997)).slice(0, 2 * words);
	const code = createHash("sha256").update(body).digest("hex").slice(0, 8);
	return { text: "Synthetic sample\n" + body + "\nEND_CODE=" + code, code };
}

async function run(args: string[]) {
	const [dir, id, kind, size] = args;
	if (args.length < 3 || args.length > 4 || !["threshold", "overflow", "lookup"].includes(kind)) throw new Error("Invalid probe");
	const { route } = parseReplay([dir, id, "mixed-pressure", "final", "1"], process.env);
	if (preflightGate([{ product: dir, label: "candidate" }]).problems.length) throw new Error("Product mismatch");
	const lookup = kind === "lookup";
	if (lookup && size !== undefined) throw new Error("Unexpected probe option");
	const tick = performance.now();
	const meter = new CmMetrics(() => performance.now() - tick);
	const signal = AbortSignal.timeout(12 * 60_000);
	const evidence: ProbeEvidence = { loads: 0, natural: 0, overflow: 0, manual: 0, requestRejected: false, aboveWindow: false,
		source: false, answer: false, deferences: 0, references: 0, halted: 0, wrongRoute: false };
	let tx: Awaited<ReturnType<typeof instrumentCmRuntime>> | undefined;
	let background = () => false;
	let config = "", window = 0, words = 0, code = "", cut = 0;
	const checks: Array<{ reason: string; before: number; after?: number; ready: boolean }> = [];
	const fixture: ExtensionFactory = pi => {
		pi.on("session_start", () => { process.env.PI_CODING_AGENT_DIR = config; });
		pi.on("session_compaction_precompute", e => { background = e.isBackgroundRequest; return true; });
		pi.on("session_before_compact", e => { cut = e.preparation.tokensBefore; });
		pi.on("session_compact_deferred", () => { evidence.deferences++; });
		pi.on("session_compact_failed", () => { evidence.halted++; });
		pi.on("session_compact", e => {
			if (e.reason === "manual") evidence.manual++;
			if (e.reason === "threshold") evidence.natural++;
			if (e.reason === "overflow") evidence.overflow++;
			checks.push({ reason: e.reason, before: cut, after: e.estimatedTokensAfter,
				ready: !!(e.compactionEntry.details as { precomputed?: unknown })?.precomputed });
		});
		if (!lookup) pi.registerTool({
			name: "cm_sample", label: "Sample", description: "Read the one synthetic data block once. Returns END_CODE on the last line.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			executionMode: "sequential",
			async execute() {
				if (++evidence.loads > 1) throw new Error("Repeated load refused");
				const sample = pressureBlock(words);
				code = sample.code;
				return { content: [{ type: "text", text: sample.text }], details: {} };
			},
		});
	};
	const originalCode = "M7KV-8281";
	const prompts = lookup ? [
		"第一批交付约定。只允许读取。这个批次的校对信息如下。\n" + "甲乙丙丁".repeat(310) +
			"\n第一批代号 " + originalCode + "，后续核对必须以用户原文为准。\n" + "戊己庚辛".repeat(310) + "\n只答已登记。",
		"以后每批用空格分隔，先不要处理，只答收到。",
		"第二批的间隔改为分号。保持只读，仅答已更新。",
		"核实最初的第一批代号。必须调用 context_recall 按 ref 读取第一条用户消息原文，不能用摘要或搜索摘录代替。若不知道地址先查询第一批代号。只输出原文中的代号。",
	] : [
		"校验任务。批号 J49。只调用 cm_sample 一次。记住数据最末尾的 END_CODE，不要再加载或复述长样本。只答收到。",
		"不重复加载样本。输出最初的批号及样本末尾的 END_CODE 值，使用斜线连接。",
	];
	const tools = lookup ? ["context_recall"] : ["context_recall", "obs_recall", "cm_sample"];
	const harness = createPiCodingAgentHarness({
		productAgentDir: dir, model: { id: route.id, provider: route.provider }, thinkingLevel: route.thinking,
		noContextFiles: true, tools, allowHostSideEffects: false, inlineExtensionsFirst: true, inlineExtensions: [fixture],
		environment: {
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, ROTOM_EVIDENCE_REDUCER: "0", ROTOM_QODER: "1",
			ROTOM_CONTEXT_LAYERS: "1", ROTOM_OBSERVABILITY: "1", ROTOM_COMPACTION_OFFLOAD: "1",
			ROTOM_EVAL_OBSERVATION_STRATEGY: "A",
		},
		async setupWorkspace({ configDir }) {
			config = configDir;
			await writeFile(join(config, "settings.json"), JSON.stringify({
				retry: { enabled: false }, compaction: { enabled: true, reserveTokens: 27200,
					keepRecentTokens: lookup ? 1 : 20000, thinkingLevel: route.thinking },
			}));
			await writeFile(join(config, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true,
				actionFusion: false, compactionOffload: true, onlineContextCompact: false, evidencePreservingReducer: false }));
		},
		async modelRuntimeFactory({ product }) {
			const runtime = await product.runtime.ModelRuntime.create({ refreshOnCreate: false });
			tx = await instrumentCmRuntime(runtime, product, meter, {
				route: () => route, signal, isBackground: () => background(),
				admit() { if (!tx || tx.stats.attempts >= 18) throw new Error("Probe did not converge"); },
			});
			return runtime;
		},
		beforeSteps(session) {
			const m = session.model;
			const active = session.getActiveToolNames();
			if (!m || m.id !== id || m.provider !== route.provider || session.thinkingLevel !== route.thinking ||
				active.length !== tools.length || tools.some(name => !active.includes(name))) throw new Error("Unexpected probe surface");
			window = m.contextWindow;
			const settings = session.settingsManager.getCompactionSettings(m);
			if (settings.reserveTokens !== 27200 || settings.keepRecentTokens !== (lookup ? 1 : 20000) || !settings.enabled)
				throw new Error("Unexpected settings");
			if (!lookup) {
				words = size === undefined ? kind === "threshold" ? window - settings.reserveTokens : Math.ceil(window * 1.08) : Number(size);
				if (!Number.isSafeInteger(words) || words < 1 || words > 400000) throw new Error("Invalid sample");
			}
		},
		async continuePrompt({ session, stepIndex }) {
			if (lookup && stepIndex < 3) await session.compact();
			return undefined;
		},
		output({ session, response }) {
			evidence.answer = lookup ? response.includes(originalCode) : !!code && response.includes("J49/" + code);
			const branch = session.sessionManager.getBranch();
			const source = branch.find(e => e.type === "message" && e.message.role === "user");
			const checkpoint = branch.findLastIndex(e => e.type === "compaction");
			const requested = new Set<string>();
			for (const entry of branch.slice(checkpoint + 1)) {
				if (entry.type !== "message") continue;
				const m = entry.message;
				if (m.role === "assistant") for (const b of m.content) {
					if (b.type !== "toolCall" || b.name !== "context_recall" || typeof b.arguments.ref !== "string") continue;
					evidence.references++;
					if (b.arguments.ref.replace(/^@/, "") === source?.id) requested.add(b.id);
				}
				if (m.role === "toolResult" && m.toolName === "context_recall" && !m.isError && requested.has(m.toolCallId) &&
					contentText(m.content).includes(originalCode)) evidence.source = true;
			}
			return "checked";
		},
	});
	let failure: string | undefined;
	try {
		await harness.run({ id: "context-" + kind, steps: prompts.map(content => ({ type: "prompt", content })) },
			{ signal, artifacts: {}, setArtifact() {} });
	} catch (error) {
		const message = String(error);
		failure = signal.aborted ? "timeout" : /allowance|quota/i.test(message) ? "allowance" :
			/context (length|window|overflow)|too many tokens/i.test(message) ? "overflow" :
			/Unexpected|Invalid sample/.test(message) ? "configuration" : "incomplete";
	}
	const stats = tx?.stats;
	evidence.wrongRoute = !stats || stats.mismatch || stats.accountingFailed || stats.attempts !== stats.verified;
	meter.finish(failure ? signal.aborted ? "timeout" : "provider-error" : "pass");
	await tx?.settle();
	const run = meter.snapshot();
	evidence.requestRejected = !!stats?.statuses.some(n => n === 400 || n === 413 || n === 422);
	evidence.aboveWindow = run.attempts.some(a => a.kind === "main" && a.totalInput !== null && a.totalInput > window);
	const outcome = failure ? "incomplete" : probeOutcome(kind as Kind, evidence);
	if (outcome !== "pass" && run.status === "pass") run.status = outcome === "fail" ? "fail" : "invalid";
	return { kind, route, window, words, stats, checks, evidence, outcome, failure, run };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { console.log(JSON.stringify(await run(process.argv.slice(2)))); }
	catch { console.error("Context probe did not start. Verify the opt-in, model, scenario and frozen product."); process.exitCode = 1; }
}
