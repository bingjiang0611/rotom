/** Opt-in, one product session. These are mechanism checks, never timings for the matched matrix. */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CmMetrics } from "./cm-metrics.ts";
import { parseReplay, summarizeCredits } from "./cm-replay.ts";
import { CM_ROUTES, instrumentCmRuntime, type CmRoute } from "./cm-transport.ts";
import { preflightGate } from "./loop/gate-preflight.ts";
import { createPiCodingAgentHarness } from "./pi-harness.ts";
import { contentText } from "./pi-harness-lifecycle.ts";

const kinds = ["threshold", "overflow", "lookup", "background", "switch", "offload", "native", "append", "omit-error", "edit-history"] as const;
type Kind = typeof kinds[number];
const candidateControl = (kind: Kind) => kind === "append" || kind === "omit-error" || kind === "edit-history";
export type ProbeEvidence = {
	loads: number; natural: number; overflow: number; manual: number; requestRejected: boolean; aboveWindow: boolean;
	source: boolean; answer: boolean; deferrals: number; references: number; halted: number; wrongRoute: boolean;
	applied?: number; delta?: number; switched?: boolean; inFlight?: boolean; cancelled?: boolean; records?: number;
	primed?: boolean; answerIssue?: ReturnType<typeof answerIssue>;
};

export function valueMatches(response: string, expected: string) {
	return response.trim() === expected || response.trim() === "`" + expected + "`";
}

export function answerIssue(response: string, expected: string) {
	if (valueMatches(response, expected)) return undefined;
	if (expected.startsWith("K57/") && response.includes("J49/")) return "obsolete";
	return response.includes(expected) ? "extra" : "other";
}

export function probeOutcome(kind: Kind, r: ProbeEvidence) {
	if (r.wrongRoute) return "invalid";
	if (r.halted) return "fail";
	if (kind === "native" || kind === "offload") {
		if (r.loads !== 5 || (kind === "native" && (r.deferrals || r.records))) return "fail";
		if (kind === "native" ? !r.natural : !r.deferrals) return "not-triggered";
		return r.answer && (kind === "native" || (r.source && r.records === 1)) ? "pass" : "fail";
	}
	if (r.loads > 1) return "fail";
	if (candidateControl(kind)) {
		if (!r.primed || !r.natural) return "not-triggered";
		if (r.natural !== 1 || r.delta !== 1 || (kind === "edit-history" && r.applied)) return "fail";
	}
	if (kind === "background") {
		if (!r.applied) return "not-triggered";
		if (r.delta !== 1 || r.natural !== 1) return "fail";
	}
	if (kind === "switch") {
		if (!r.inFlight || !r.switched) return "not-triggered";
		if (!r.cancelled || r.applied) return "fail";
	}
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
	const [dir, id, name, size] = args;
	const kind = kinds.find(k => k === name);
	if (args.length < 3 || args.length > 4 || !kind) throw new Error("Invalid probe");
	const { route } = parseReplay([dir, id, "mixed-pressure", "final", "1"], process.env);
	if (preflightGate([{ product: dir, label: "candidate" }]).problems.length) throw new Error("Product mismatch");
	const lookup = kind === "lookup";
	const medium = kind === "offload" || kind === "native";
	const control = candidateControl(kind);
	const delta = control || kind === "background";
	const hot = kind === "background" || kind === "switch";
	if ((lookup || medium || control) && size !== undefined) throw new Error("Unexpected probe option");
	const keepRecentTokens = medium || control ? 2000 : lookup ? 1 : 20000;
	const enabled = kind !== "native";
	let selected: CmRoute = route;
	let runtime: import("./product-runtime.ts").ProductRuntimeSelection["runtime"]["ModelRuntime"]["prototype"] | undefined;
	const phases: string[] = [];
	let tick = 0, started = 0;
	let productCommit: string | undefined;
	let readCredits: (() => ReturnType<typeof summarizeCredits>) | undefined;
	const meter = new CmMetrics(() => tick ? performance.now() - tick : 0);
	const signal = AbortSignal.timeout(12 * 60_000);
	const evidence: ProbeEvidence = { loads: 0, natural: 0, overflow: 0, manual: 0, requestRejected: false, aboveWindow: false,
		source: false, answer: false, deferrals: 0, references: 0, halted: 0, wrongRoute: false };
	let tx: Awaited<ReturnType<typeof instrumentCmRuntime>> | undefined;
	let background = () => false;
	let config = "", window = 0, words = 0, code = "", cut = 0, first = "";
	const checks: Array<{ reason: string; before: number; after?: number; ready: boolean; waitMs: number }> = [];
	const fixture: ExtensionFactory = pi => {
		pi.on("session_start", () => { process.env.PI_CODING_AGENT_DIR = config; });
		pi.on("session_compaction_precompute", e => {
			background = e.isBackgroundRequest;
			e.observe?.(event => {
				phases.push(event.phase === "end" ? event.reason : event.phase);
				if (event.phase === "end" && (event.reason === "model" || event.reason === "thinking")) evidence.cancelled = true;
			});
			return true;
		});
		pi.on("session_before_compact", e => { cut = e.preparation.tokensBefore; started = performance.now(); });
		pi.on("session_compact_deferred", () => { evidence.deferrals++; });
		pi.on("session_compact_failed", () => { evidence.halted++; });
		pi.on("session_compact", e => {
			if (e.reason === "manual") evidence.manual++;
			if (e.reason === "threshold") evidence.natural++;
			if (e.reason === "overflow") evidence.overflow++;
			checks.push({ reason: e.reason, before: cut, after: e.estimatedTokensAfter, waitMs: performance.now() - started,
				ready: !!(e.compactionEntry.details as { precomputed?: unknown })?.precomputed });
			if (checks.at(-1)?.ready) evidence.applied = (evidence.applied ?? 0) + 1;
		});
		if (delta) pi.registerTool({
			name: "cm_delta", label: "Delta", description: "Read the newly requested update once.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute() {
				evidence.delta = (evidence.delta ?? 0) + 1;
				if (evidence.delta > 1) throw new Error("Repeated delta refused");
				return { content: [{ type: "text", text: "X".repeat(control ? 64000 : 128000) + "\nDELTA=T83" }], details: {} };
			},
		});
		if (!lookup) pi.registerTool({
			name: "cm_sample", label: "Sample", description: medium ? "Load the next shard. Only five available." :
				"Read the one synthetic data block once. Returns END_CODE on the last line.",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			executionMode: "sequential",
			async execute() {
				if (++evidence.loads > (medium ? 5 : 1)) throw new Error("Repeated load refused");
				const sample = pressureBlock(words + evidence.loads - 1);
				if (!first) { code = sample.code; first = sample.text; }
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
	] : medium ? [
		...Array.from({ length: 5 }, (_, i) => "逐片校验。用 cm_sample 仅调用一次取得第 " + (i + 1) + " 份分片。只答收到。"),
		"输出第一份分片末尾的 END_CODE 值。如果已换成 obs_recall 指针，须从偏移量零回读该分片再回答。不要重新加载分片。",
	] : [
		"校验任务。批号 J49。只调用 cm_sample 一次。记住数据最末尾的 END_CODE，不要再加载或复述长样本。只答收到。",
		delta ? "新增要求。不要再加载原始样本。只用 cm_delta 一次获取更新。按批号、END_CODE、DELTA 的顺序输出三个值，斜线连接。"
			: "不重复加载样本。输出最初的批号及样本末尾的 END_CODE 值，使用斜线连接。",
	];
	const tools = lookup ? ["context_recall"] : ["context_recall", "obs_recall", "cm_sample"];
	if (delta) tools.push("cm_delta");
	const harness = createPiCodingAgentHarness({
		productAgentDir: dir, model: { id: route.id, provider: route.provider }, thinkingLevel: route.thinking,
		noContextFiles: true, tools, allowHostSideEffects: false, inlineExtensionsFirst: true, inlineExtensions: [fixture],
		environment: {
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, ROTOM_EVIDENCE_REDUCER: "0", ROTOM_QODER: "1",
			ROTOM_CONTEXT_LAYERS: "1", ROTOM_OBSERVABILITY: "1", ROTOM_COMPACTION_OFFLOAD: enabled ? "1" : "0",
			ROTOM_EVAL_OBSERVATION_STRATEGY: "A",
		},
		async setupWorkspace({ configDir }) {
			config = configDir;
			await writeFile(join(config, "settings.json"), JSON.stringify({
				retry: { enabled: false }, compaction: { enabled: true, reserveTokens: 27200,
					keepRecentTokens, thinkingLevel: route.thinking },
			}));
			await writeFile(join(config, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true,
				actionFusion: false, compactionOffload: enabled, onlineContextCompact: false, evidencePreservingReducer: false }));
		},
		async modelRuntimeFactory({ product }) {
			runtime = await product.runtime.ModelRuntime.create({ refreshOnCreate: false });
			tx = await instrumentCmRuntime(runtime, product, meter, {
				route: () => selected, signal, isBackground: () => background(),
				admit() { if (!tx || tx.stats.attempts >= 18) throw new Error("Probe did not converge"); },
			});
			return runtime;
		},
		beforeSteps(session, manifest) {
			productCommit = manifest.product.gitHead;
			if (!productCommit || manifest.product.gitDirty !== false) throw new Error("Unexpected product identity");
			if (route.provider === "qoder" && kind !== "switch") {
				const manager = session.sessionManager;
				const scope = manager.getSessionId();
				readCredits = () => summarizeCredits(manager.getEntries(), scope, id);
			}
			const m = session.model;
			const active = session.getActiveToolNames();
			if (!m || m.id !== id || m.provider !== route.provider || session.thinkingLevel !== route.thinking ||
				active.length !== tools.length || tools.some(name => !active.includes(name))) throw new Error("Unexpected probe surface");
			window = m.contextWindow;
			const settings = session.settingsManager.getCompactionSettings(m);
			if (settings.reserveTokens !== 27200 || settings.keepRecentTokens !== keepRecentTokens || !settings.enabled)
				throw new Error("Unexpected settings");
			if (medium || control) {
				words = control ? 41500 : 3800;
				session.settingsManager.applyOverrides({ compaction: { reserveTokens: window - (control ? 48000 : 19000) } });
			} else if (!lookup) {
				const target = kind === "overflow" ? Math.ceil(window * 1.08) : window - settings.reserveTokens - (hot ? 20000 : 0);
				words = size === undefined ? target : Number(size);
				if (!Number.isSafeInteger(words) || words < 1 || words > 400000) throw new Error("Invalid sample");
			}
			tick = performance.now();
		},
		async continuePrompt({ session, stepIndex }) {
			if (lookup && stepIndex < 3) await session.compact();
			if (control && stepIndex === 0) {
				evidence.primed = phases.includes("request") && !checks.length;
				const manager = session.sessionManager;
				if (kind === "omit-error") {
					// Synthetic local history only. No failed provider call or usage is invented by the meter.
					const target = manager.appendMessage({
						role: "assistant", api: route.api, provider: route.provider, model: id,
						content: [], stopReason: "error", errorMessage: "Synthetic empty attempt", timestamp: Date.now(),
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					});
					manager.appendContextEdit(target, null);
				} else if (kind === "edit-history") {
					const source = manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
					if (!source) throw new Error("Unexpected missing input");
					manager.appendContextEdit(source.id, { content: prompts[0].replace("J49", "K57") });
				}
				session.refreshContext();
			}
			if (kind === "switch" && stepIndex === 0) {
				const next = CM_ROUTES.find(m => m.id === (route.id === "dfmodel" ? "Deepseek-V4.1-Flash-1214" : "dfmodel"))!;
				const model = runtime?.getModel(next.provider, next.id);
				if (!model) throw new Error("Unexpected missing model");
				evidence.inFlight = phases.includes("request") && !phases.includes("ready") && !phases.includes("error");
				await session.setModel(model, { persist: false, thinkingLevel: next.thinking });
				session.settingsManager.applyOverrides({ compaction: { thinkingLevel: next.thinking } });
				selected = next;
				evidence.switched = session.model?.id === next.id && session.model.provider === next.provider &&
					session.thinkingLevel === next.thinking;
				if (!evidence.switched) throw new Error("Unexpected switch");
			}
			return undefined;
		},
		output({ session, response }) {
			const expected = medium ? code : (kind === "edit-history" ? "K57/" : "J49/") + code + (delta ? "/T83" : "");
			evidence.answerIssue = answerIssue(response, lookup ? originalCode : expected);
			evidence.answer = (lookup || !!code) && evidence.answerIssue === undefined;
			const branch = session.sessionManager.getBranch();
			evidence.records = branch.filter(e => e.type === "custom" && e.customType === "sol-pi-compaction-offload").length;
			const source = branch.find(e => e.type === "message" && e.message.role === "user");
			const finalRequest = branch.findLastIndex(e => e.type === "message" && e.message.role === "user");
			const checkpoint = branch.findLastIndex(e => e.type === "compaction");
			const release = branch.findLastIndex(e => e.type === "custom" && e.customType === "sol-pi-compaction-offload");
			evidence.requestRejected = branch.some((e, i) => i < checkpoint && e.type === "message" &&
				e.message.role === "assistant" && e.message.stopReason === "error" &&
				/context (length|window|overflow)|too many tokens|http_413/i.test(e.message.errorMessage ?? ""));
			const requested = new Set<string>();
			for (const entry of branch.slice(Math.max(checkpoint, finalRequest, release) + 1)) {
				if (entry.type !== "message") continue;
				const m = entry.message;
				if (medium && m.role === "toolResult" && m.toolName === "obs_recall" && !m.isError &&
					first && contentText(m.content).endsWith(first)) evidence.source = true;
				if (m.role === "assistant") for (const b of m.content) {
					if (b.type !== "toolCall" || b.name !== "context_recall" || typeof b.arguments.ref !== "string") continue;
					evidence.references++;
					if (b.arguments.ref.replace(/^@/, "") === source?.id) requested.add(b.id);
				}
				if (m.role === "toolResult" && m.toolName === "context_recall" && !m.isError && requested.has(m.toolCallId) &&
					contentText(m.content).includes(originalCode)) evidence.source = true;
			}
			meter.markJudged();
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
	evidence.requestRejected &&= !!stats?.statuses.some(n => n === 400 || n === 413 || n === 422);
	evidence.aboveWindow = run.attempts.some(a => a.kind === "main" && a.totalInput !== null && a.totalInput > window);
	const outcome = failure ? "incomplete" : probeOutcome(kind, evidence);
	if (outcome !== "pass" && run.status === "pass") run.status = outcome === "fail" ? "fail" : "invalid";
	return { kind, route, selected, productCommit, window, words, stats, phases, checks, evidence, outcome, failure, run, credits: readCredits?.() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { console.log(JSON.stringify(await run(process.argv.slice(2)))); }
	catch { console.error("Context probe did not start. Verify the opt-in, model, scenario and frozen product."); process.exitCode = 1; }
}
