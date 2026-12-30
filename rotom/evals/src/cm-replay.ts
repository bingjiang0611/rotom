/** One isolated, opt-in synthetic task. Only counts, timings and public configuration leave the harness. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentSession, ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { CM_CASE_IDS, createCmCase, type CmVerdict } from "./cm-cases.ts";
import { CmMetrics, type CmStatus } from "./cm-metrics.ts";
import { CM_ROUTES, instrumentCmRuntime, type CmRoute } from "./cm-transport.ts";
import { createPiCodingAgentHarness } from "./pi-harness.ts";
import { preflightGate } from "./loop/gate-preflight.ts";

const arms = ["baseline", "A", "B", "C", "final", "switch", "revoke-control", "no-recall"] as const;
const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});
export function parseReplay(args: string[], env: NodeJS.ProcessEnv) {
	if (env.ROTOM_EVAL_CM_LIVE !== "1") throw new Error("Requires explicit live synthetic replay authorization");
	const [product, model, task, name, n] = args;
	const route = CM_ROUTES.find((m) => m.id === model);
	const id = CM_CASE_IDS.find((i) => i === task);
	const arm = arms.find((a) => a === name);
	if (
		args.length !== 5 ||
		!product ||
		!isAbsolute(product) ||
		!route ||
		!id ||
		!arm ||
		!/^\d+$/.test(n) ||
		Number(n) < 1 ||
		!Number.isSafeInteger(Number(n))
	)
		throw new Error("Expected absolute product, approved model, case, arm and repetition");
	if (["switch", "revoke-control", "no-recall"].includes(arm) && id !== "triple-recovery")
		throw new Error("Wrong case for recovery control");
	if (env.ROTOM_PI || env.ROTOM_EVAL_BASELINE_ENV || env.ROTOM_EVAL_BASELINE_EXCLUDE_RESOURCES ||
		Object.keys(env).some(k => k.startsWith("ROTOM_EVAL_PRODUCT_GIT_")))
		throw new Error("Unexpected product overrides");
	return { product, route, id, arm, repetition: Number(n) };
}

export function summarizeCredits(entries: readonly unknown[], sessionId: string, modelId: string) {
	const receipts = new Map<string, { cost: number; billable: boolean } | null>();
	let unknown = 0,
		reported = 0,
		credits = 0,
		nonBillable = 0;
	for (const item of entries) {
		const entry = obj(item);
		if (entry.type !== "custom" || entry.customType !== "qoder-credit-observation-v1") continue;
		const d = obj(entry.data);
		if (d.sessionId !== sessionId) continue;
		if (typeof d.requestId !== "string" || !d.requestId || d.requestId.length > 128) {
			unknown++;
			continue;
		}
		const prior = receipts.get(d.requestId);
		const valid =
			d.version === 1 &&
			d.modelId === modelId &&
			d.status === "reported" &&
			d.outcome === "complete" &&
			typeof d.credits === "number" &&
			Number.isFinite(d.credits) &&
			d.credits >= 0 &&
			typeof d.billable === "boolean";
		const same = prior === undefined || (prior && prior.cost === d.credits && prior.billable === d.billable);
		receipts.set(d.requestId, valid && same ? { cost: Number(d.credits), billable: d.billable === true } : null);
	}
	for (const receipt of receipts.values()) {
		if (!receipt) {
			unknown++;
			continue;
		}
		reported++;
		if (receipt.billable) credits += receipt.cost;
		else nonBillable++;
	}
	return { reported, unknown, credits: reported ? credits : null, nonBillable };
}

function observe(mainRequests: () => number) {
	let started = 0,
		isBackground = () => false;
	const times = new Map<string, number>();
	const completed: number[] = [];
	const checks: { reason: string; ms: number; outcome: string; before: number; after?: number; mainBefore: number }[] = [];
	let before = 0;
	const candidates: {
		reason: string;
		reportedTokens: number;
		reports: number;
		requests: number;
		waitMs: number | null;
		generationMs: number | null;
	}[] = [];
	const hook: ExtensionFactory = (pi) => {
		pi.on("session_compaction_precompute", (e) => {
			isBackground = e.isBackgroundRequest;
			let tokens = 0,
				requests = 0,
				reports = 0,
				begin = 0,
				ready = 0,
				take = 0;
			e.observe?.((update) => {
				if (update.phase === "start") begin = performance.now();
				if (update.phase === "take") take = performance.now();
				if (update.phase === "ready") ready = performance.now();
				if (update.phase === "request") requests++;
				if (update.phase === "usage" && update.totalTokens > 0) {
					tokens += update.totalTokens;
					reports++;
				}
				if (update.phase === "end")
					candidates.push({
						reason: update.reason,
						reportedTokens: tokens,
						reports,
						requests,
						waitMs: take ? Math.max(0, (ready || performance.now()) - take) : null,
						generationMs: ready ? ready - begin : null,
					});
			});
			return true;
		});
		pi.on("session_before_compact", (event) => {
			started = performance.now();
			before = event.preparation.tokensBefore;
		});
		pi.on("session_compact", (event) => {
			const now = performance.now();
			if (candidates.at(-1)?.reason === "selected" && obj(event.compactionEntry.details).precomputed)
				candidates.at(-1)!.reason = "applied";
			completed.push(now);
			checks.push({
				reason: event.reason,
				mainBefore: mainRequests(),
				ms: now - started,
				outcome: obj(event.compactionEntry.details).precomputed ? "background" : event.fromExtension ? "extension" : "foreground",
				before,
				after: event.estimatedTokensAfter,
			});
		});
		pi.on("session_compact_failed", (event) => {
			checks.push({ reason: event.reason, mainBefore: mainRequests(), ms: performance.now() - started, outcome: event.aborted ? "cancelled" : "failed", before });
		});
		pi.on("session_compact_deferred", (event) => {
			checks.push({
				reason: event.reason,
				mainBefore: mainRequests(),
				ms: performance.now() - started,
				outcome: "deferred",
				before,
				after: event.estimatedTokensAfter,
			});
		});
		pi.on("tool_call", (e) => {
			times.set(e.toolCallId, performance.now());
		});
	};
	return {
		hook,
		isBackground: () => isBackground(),
		checks,
		candidates,
		firstActions(verdict: CmVerdict) {
			const actions = verdict.firstCorrectActions.map((a) => times.get(a.toolCallId)).filter((v): v is number => v !== undefined);
			return completed.map((end, i) => {
				const start = actions.find((t) => t >= end && t < (completed[i + 1] ?? Infinity));
				return start === undefined ? null : start - end;
			});
		},
	};
}

function countHistory(entries: readonly SessionEntry[]) {
	let recalled = 0,
		queries = 0,
		refReads = 0,
		recallErrors = 0,
		offloads = 0,
		savings = 0,
		originalRefs = 0,
		recallChars = 0,
		recallImages = 0;
	for (const e of entries) {
		if (e.type === "custom" && e.customType === "sol-pi-compaction-offload") {
			offloads++;
			const data = obj(e.data);
			savings += Number(data.estimatedTokensBefore) - Number(data.estimatedTokensAfter);
		}
		if (e.type === "compaction" && obj(e.details).handoff) originalRefs++;
		if (e.type !== "message") continue;
		if (e.message.role === "toolResult" && ["context_recall", "obs_recall"].includes(e.message.toolName)) {
			recalled++;
			if (e.message.isError) recallErrors++;
			for (const part of e.message.content)
				if (part.type === "text") recallChars += part.text.length;
				else recallImages++;
		}
		if (e.message.role === "assistant")
			for (const b of e.message.content)
				if (b.type === "toolCall" && b.name === "context_recall") {
					if (b.arguments.query) queries++;
					if (b.arguments.ref) refReads++;
				}
	}
	return { offloads, estimatedReleased: savings, originalRefs, recalled, queries, refReads, recallErrors, recallChars, recallImages };
}

async function packEvidence(session: AgentSession) {
	const root = session.sessionManager.getSessionDir();
	if (!root) return undefined;
	const file = join(root, "sol-pi", session.sessionManager.getSessionId(), "observation-pack", "ledger.jsonl");
	let events: string;
	try {
		events = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { full: 0, short: 0, first: 0, earliest: null };
		throw error;
	}
	let full = 0,
		short = 0,
		first = 0,
		earliest = Infinity;
	for (const line of events.trim().split("\n")) {
		if (!line) continue;
		const event = JSON.parse(line);
		if (event.event === "full") full++;
		if (event.event === "placeholder") {
			short++;
			if (event.sendNumber === 1) first++;
			if (Number.isSafeInteger(event.sendNumber)) earliest = Math.min(earliest, event.sendNumber);
		}
	}
	return { full, short, first, earliest: Number.isFinite(earliest) ? earliest : null };
}

export async function runReplay(args: string[]) {
	const selection = parseReplay(args, process.env);
	const { product: dir, id, arm, repetition } = selection;
	if (preflightGate([{ product: dir, label: arm === "baseline" ? "baseline" : "candidate" }]).problems.length)
		throw new Error("Product preflight failed");
	const fixture = createCmCase(id, {
		seed: `paired-${repetition}`,
		recall: arm !== "no-recall",
		reauthorize: arm === "revoke-control",
	});
	const trip = arm === "switch";
	const switchIds =
		selection.route.provider === "tokenswitch"
			? [selection.route.id, "ultimate", "gpt-6.3-astra", selection.route.id]
			: ["ultimate", "gpt-6.3-astra", "gemini-4-neon", "ultimate"];
	if (trip && switchIds[0] !== selection.route.id) throw new Error("Wrong route for handoff");
	let selected: CmRoute = selection.route;
	let started = 0;
	const meter = new CmMetrics(() => (started ? performance.now() - started : 0));
	const signal = AbortSignal.timeout(30 * 60_000);
	let tx: Awaited<ReturnType<typeof instrumentCmRuntime>> | undefined;
	const tracker = observe(() => tx?.stats.main ?? 0);
	let runtime: import("./product-runtime.ts").ProductRuntimeSelection["runtime"]["ModelRuntime"]["prototype"] | undefined;
	let workspaceConfig = "",
		threshold = 0,
		cap = false;
	let observed: ReturnType<typeof countHistory> | undefined;
	let readCredits: (() => ReturnType<typeof summarizeCredits>) | undefined;
	let pack: Awaited<ReturnType<typeof packEvidence>>;
	let fixtureDigest: string | undefined;
	let resourceDigest: string | undefined;
	let firstActions: (number | null)[] = [];
	let verdict: CmVerdict | undefined;
	let phase = "startup",
		failure: string | undefined;
	let code: string | undefined;
	const thresholds: number[] = [];
	const routed: string[] = [];
	const before: ExtensionFactory = (pi) => {
		// Bind native providers using the existing account. Redirect only the synthetic session's feature settings.
		pi.on("session_start", () => {
			process.env.PI_CODING_AGENT_DIR = workspaceConfig;
		});
		pi.on("session_shutdown", () => { if (started) meter.markJudged(); });
		tracker.hook(pi);
	};
	const check = (session: AgentSession) => {
		const model = session.model;
		if (!model || model.id !== selected.id || model.provider !== selected.provider || session.thinkingLevel !== selected.thinking)
			throw new Error("selection rejected");
		if (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0) throw new Error("bad window");
		routed.push(selected.id);
		const pressure = id === "mixed-pressure";
		const reserveTokens = pressure ? model.contextWindow - 32000 : Math.min(27200, Math.ceil(model.contextWindow / 10));
		if (reserveTokens < 0) throw new Error("bad window");
		threshold = model.contextWindow - reserveTokens;
		thresholds.push(threshold);
		session.settingsManager.applyOverrides({
			compaction: {
				enabled: true,
				reserveTokens,
				keepRecentTokens: pressure ? 2000 : id === "triple-recovery" ? 1 : 20000,
				thinkingLevel: selected.thinking,
			},
		});
		const tools = session.getActiveToolNames();
		if (fixture.tools.some((t) => !tools.includes(t)) || tools.some((t) => !fixture.tools.includes(t)))
			throw new Error("tool mismatch");
	};
	const harness = createPiCodingAgentHarness({
		productAgentDir: dir,
		model: { provider: selected.provider, id: selected.id },
		thinkingLevel: selected.thinking,
		tools: fixture.tools,
		allowHostSideEffects: false,
		noContextFiles: true,
		inlineExtensionsFirst: true,
		inlineExtensions: [before, fixture.extension],
		environment: {
			ROTOM_EVIDENCE_REDUCER: "0",
			ROTOM_QODER: "1",
			ROTOM_COMPACTION_OFFLOAD: "1",
			ROTOM_OBSERVABILITY: "1",
			ROTOM_CONTEXT_LAYERS: arm === "no-recall" ? "0" : "1",
			PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
			ROTOM_EVAL_OBSERVATION_STRATEGY: arm === "B" || arm === "C" ? arm : "A",
		},
		async setupWorkspace({ workspace, configDir }) {
			workspaceConfig = configDir;
			await writeFile(
				join(configDir, "settings.json"),
				JSON.stringify({ retry: { enabled: false }, compaction: { enabled: true, thinkingLevel: selected.thinking } }),
			);
			await writeFile(
				join(configDir, "sol-pi.json"),
				JSON.stringify({
					version: 1,
					actionFusion: false,
					observationPack: true,
					compactionOffload: true,
					evidencePreservingReducer: false,
					onlineContextCompact: false,
				}),
			);
			await fixture.setup(workspace);
		},
		async modelRuntimeFactory({ product }) {
			const r = await product.runtime.ModelRuntime.create({ refreshOnCreate: false });
			runtime = r;
			tx = await instrumentCmRuntime(r, product, meter, {
				route: () => selected,
				isBackground: tracker.isBackground,
				signal,
				admit() {
					if (!tx || tx.stats.attempts >= 100) {
						cap = true;
						throw new Error("task did not converge");
					}
				},
			});
			return r;
		},
		beforeSteps(session, manifest) {
			code = manifest.product.gitHead;
			if (manifest.product.gitDirty !== false || !code) throw new Error("Expected frozen product");
			check(session);
			resourceDigest = createHash("sha256").update(JSON.stringify(
				manifest.product.resources.map(r => [r.key, r.digest]),
			)).digest("hex");
			fixtureDigest = createHash("sha256").update(JSON.stringify([
				manifest.workspaceFixtureDigest, fixture.scenario, fixture.script, fixture.tools, repetition,
			])).digest("hex");
			if (!trip && selected.provider === "qoder") {
				const manager = session.sessionManager;
				const scope = manager.getSessionId();
				readCredits = () => summarizeCredits(manager.getEntries(), scope, selected.id);
			}
			started = performance.now();
			phase = "prompt";
		},
		async continuePrompt({ session, stepIndex }) {
			if (fixture.compactAfterTurns.includes(stepIndex)) {
				phase = "compaction";
				await session.compact();
			}
			fixture.afterTurn(stepIndex);
			if (trip && stepIndex + 1 < switchIds.length) {
				phase = "switch";
				const route = CM_ROUTES.find((m) => m.id === switchIds[stepIndex + 1])!;
				const model = runtime?.getModel(route.provider, route.id);
				if (!model) throw new Error("model not found");
				selected = route;
				await session.setModel(model, { thinkingLevel: route.thinking, persist: false });
				check(session);
			}
			phase = "prompt";
			return undefined;
		},
		async output({ session }) {
			phase = "judge";
			verdict = await fixture.judge(session);
			meter.markJudged();
			firstActions = tracker.firstActions(verdict);
			observed = countHistory(session.sessionManager.getBranch());
			pack = await packEvidence(session);
			return "scored";
		},
	});
	let status: CmStatus = "invalid";
	try {
		await harness.run(fixture.scenario, { signal, artifacts: {}, setArtifact() {} });
		if (verdict) status = verdict.status;
	} catch (err) {
		const msg = String(err);
		const statusCode = tx?.stats.statuses.findLast((code) => code >= 400);
		failure = /monthly.*allowance|allowance reached|reached today.s.*limit/i.test(msg)
			? "allowance"
			: statusCode
				? String(statusCode)
				: ([
						"model not found",
						"selection rejected",
						"tool mismatch",
						"bad window",
						"timeout",
						"credentials",
						"API key",
						"quota",
						"429",
						"403",
						"401",
						"402",
						"ENOTFOUND",
						"context overflow",
						"context length",
						"unknown model",
						"no longer",
						"extension",
						"max tokens",
						"empty summary",
						"exceeds budget",
						"nothing to compact",
						"already compacted",
					].find((v) => msg.toLowerCase().includes(v.toLowerCase())) ?? "other");
		if (signal.aborted) status = "timeout";
		else if (tx?.stats.errors) status = "provider-error";
		else if (cap || phase === "compaction") status = "fail";
	}
	const stats = tx?.stats;
	if (stats?.mismatch) failure = "model-or-effort";
	if (stats?.accountingFailed) failure = "accounting";
	if (!stats || stats.mismatch || stats.accountingFailed || stats.verified !== stats.attempts || !started) {
		if (status === "pass" || status === "fail") status = "invalid";
	}
	meter.finish(status);
	await tx?.settle();
	const run = meter.snapshot();
	const credits = readCredits?.();
	const cleanupMs = started && run.wallMs !== null ? performance.now() - started - run.wallMs : null;
	const fork = JSON.parse(await readFile(join(dir, "runtime/pi/fork-build.json"), "utf8")).sourceSha256;
	const lock = createHash("sha256")
		.update(await readFile(join(dir, "extensions/third-party/package-lock.json")))
		.digest("hex");
	return {
		schema: 1,
		code,
		fork,
		lock,
		resourceDigest,
		cleanupMs,
		route: selection.route,
		routed,
		thresholds,
		id,
		arm,
		repetition,
		phase,
		failure,
		cap,
		run,
		stats,
		checks: verdict?.checks,
		activity: verdict?.activity,
		duplicateWrites: verdict?.duplicateWrites,
		firstActions,
		observed,
		credits,
		pack,
		fixtureDigest,
		compactions: tracker.checks,
		candidates: tracker.candidates,
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		console.log(JSON.stringify(await runReplay(process.argv.slice(2))));
	} catch {
		console.error("Replay could not start. Check explicit live selection and product identity.");
		process.exitCode = 1;
	}
}
