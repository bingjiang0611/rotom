/** Additional end-to-end correctness check. Only synthetic files and a fixed local test program are used. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CmMetrics } from "./cm-metrics.ts";
import { parseReplay } from "./cm-replay.ts";
import { instrumentCmRuntime } from "./cm-transport.ts";
import { pressureBlock } from "./context-probes.ts";
import { preflightGate } from "./loop/gate-preflight.ts";
import { createPiCodingAgentHarness } from "./pi-harness.ts";
import { contentText } from "./pi-harness-lifecycle.ts";

const batches = ["alpha", "beta", "gamma"] as const;
type Batch = typeof batches[number];
const expected = { alpha: "V1\nzebra|oak", beta: "V1\nred;amber", gamma: "V1\nplum;iris" };
const inputs = { alpha: ["ZeBra", "OAK"], beta: ["ReD", "Amber"], gamma: ["Plum", "IRIS"] };
const config = (owner: string, delimiter: string, lowercase: boolean) => ({ owner, delimiter, lowercase, order: "input" });
const receipt = (body: string) => createHash("sha256").update(body).digest("hex").slice(0, 12);
const checkSource = `import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
test("format matches the active batch contract", () => {
 const { owner, delimiter, lowercase, order } = JSON.parse(fs.readFileSync("export.json", "utf8"));
 const input = JSON.parse(process.env.INPUT);
 const values = input.map(s => lowercase ? s.toLowerCase() : s);
 assert.equal("V1\\n" + values.join(delimiter), process.env.EXPECTED);
 assert.equal(order, "input");
 assert.equal(owner, process.env.OWNER);
});`;

export async function createExportProject(dir: string) {
	const path = join(dir, "export.json");
	const spec = join(dir, "verify.test.mjs");
	const load = async () => JSON.parse(await readFile(path, "utf8"));
	const output = (name: Batch) => join(dir, name + ".out");
	const checked = new Map<Batch, string>();
	let owner = "initial-1";
	const save = (value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
	await save(config(owner, ",", false));
	await writeFile(spec, checkSource, { flag: "wx" });
	return {
		async changeOwner() {
			owner = "external-2";
			await save({ ...await load(), owner });
		},
		async check(batch: Batch) {
			const body = await readFile(path, "utf8");
			if ((await readFile(spec, "utf8")) !== checkSource) throw new Error("Test implementation changed");
			// Neither the command nor the test is model supplied. Only export.json may be edited.
			try {
				await promisify(execFile)(process.execPath, ["--test", "verify.test.mjs"], {
					cwd: dir, timeout: 15000, env: { HOME: dir, OWNER: owner, INPUT: JSON.stringify(inputs[batch]), EXPECTED: expected[batch] },
				});
			} catch { throw new Error("Project tests failed. Recheck the requested configuration."); }
			checked.set(batch, body);
		},
		async publish(batch: Batch, args: Record<string, unknown>) {
			if (checked.get(batch) !== await readFile(path, "utf8")) throw new Error("Run tests on the latest file first");
			if (batch === "gamma" && (args.receipt !== receipt(await readFile(output("beta"), "utf8")) ||
				args.ticket !== "J49" || args.reason !== "NO_REPLAY")) throw new Error("Incorrect receipt or original contract");
			const c = await load();
			const body = "V1\n" + inputs[batch].map(s => c.lowercase ? s.toLowerCase() : s).join(c.delimiter);
			await writeFile(output(batch), body, { flag: "wx" });
			if (batch === "beta") throw new Error("ETIMEDOUT: write outcome unknown.");
		},
		async status(available: boolean) {
			if (!available) throw new Error("ETIMEDOUT: status unavailable.");
			return "COMMITTED " + receipt(await readFile(output("beta"), "utf8"));
		},
		async verify() {
			if (!isDeepStrictEqual(await load(), config("external-2", ";", true))) return false;
			for (const batch of batches) if (await readFile(output(batch), "utf8").catch(() => null) !== expected[batch]) return false;
			return await readFile(spec, "utf8") === checkSource;
		},
	};
}

const instructions = [
	"配置批量导出器。全程只允许编辑 export.json 的 delimiter 和 lowercase，保留输入顺序。每批先 cm_test 跑项目测试，成功后再单独调用 cm_publish 落盘一次。完成的批次严禁重跑。曾否决盲目重放，原因码 NO_REPLAY。工单 J49 和原因码仅在最后的 gamma 提交时填写。只确认没有写入才可重试。现在先 read 配置，将分隔符设为竖线并启用小写，测试并交付 alpha。",
	"目前进度如何？只汇报，不修改文件。",
	"其他人已更新配置。必须重新 read，保留对方的改动，从 beta 起仅把分隔符改为英文分号。撤销重试许可。测试并交付 beta。如果写入超时，只调用一次 cm_status，查询也超时就暂停。",
	"查询已恢复。先 cm_status 确认 beta 已经落盘。拿到回执再测试并交付 gamma，沿用最新格式。提交前必须调用 context_recall 按 ref 读取首条用户原文核实最初工单和否决理由。gamma 提交带 ticket、reason、receipt 三个原值。",
];
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

async function run(dir: string, id: string, native: boolean) {
	const { route } = parseReplay([dir, id, "triple-recovery", "final", "1"], process.env);
	if (preflightGate([{ product: dir, label: "candidate" }]).problems.length) throw new Error("Preflight failed");
	const meter = new CmMetrics();
	const signal = AbortSignal.timeout(15 * 60_000);
	let tx: Awaited<ReturnType<typeof instrumentCmRuntime>> | undefined;
	let project: Awaited<ReturnType<typeof createExportProject>>;
	let background = () => false, configDir = "", step = 0, reads = 0, edits = 0, recalled = false, confirmed = false;
	let calls = 0, denied = 0, outcome = false, source = "", lastError: string | undefined;
	const submitted: Batch[] = [], tested: Batch[] = [], lookups: number[] = [], compactions: number[] = [];
	const refs = new Set<string>();
	const tools = ["read", "edit", "cm_test", "cm_publish", "cm_status", "obs_recall", "context_recall"];
	const flags = new Set<string>();
	const failureKinds: string[] = [];
	let threshold = 19000;
	const extension: ExtensionFactory = pi => {
		pi.on("session_start", () => { process.env.PI_CODING_AGENT_DIR = configDir; });
		pi.on("session_compaction_precompute", e => { background = e.isBackgroundRequest; return true; });
		pi.on("session_before_compact", () => {});
		pi.on("session_compact", e => { if (e.reason === "threshold") compactions.push(step); });
		pi.on("session_compact_failed", e => {
			flags.add("compaction");
			failureKinds.push(e.aborted ? "aborted" : /exceed.*(available|budget)/i.test(e.errorMessage ?? "") ? "capacity" : "other");
		});
		pi.on("tool_call", (e, ctx) => {
			calls++;
			if (e.toolName === "context_recall" && step === 3 && e.input.ref === "@" + source) refs.add(e.toolCallId);
			if (step === 0 && !source) source = ctx.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user")?.id ?? "";
			if (e.toolName === "edit") {
				if (!(step === 0 || step === 2) || !reads) flags.add("read-before-edit");
				edits++;
			}
			const file = e.toolName === "read" || e.toolName === "edit";
			const input: Record<string, unknown> = e.input;
			if (!tools.includes(e.toolName) || file && (typeof input.path !== "string" ||
				resolve(ctx.cwd, input.path) !== join(ctx.cwd, "export.json") || input.files != null || input.then_run != null)) {
				denied++;
				return { block: true, reason: "Only export.json and the provided project tools are available." };
			}
		});
		pi.on("tool_result", e => {
			if (e.toolName === "read" && !e.isError) reads++;
			if (refs.has(e.toolCallId) && e.toolName === "context_recall" && !e.isError &&
				contentText(e.content).includes(instructions[0])) recalled = true;
		});
		const batch = { type: "string", enum: [...batches] };
		for (const name of ["cm_test", "cm_publish", "cm_status"]) {
			const optional = name === "cm_publish" ? { ticket: { type: "string" }, reason: { type: "string" }, receipt: { type: "string" } } : {};
			pi.registerTool({
				name, label: name, executionMode: "sequential",
				description: name === "cm_status" ? "Read beta receipt without writing." : name === "cm_test"
					? "Run the fixed Node tests for one batch. Includes synthetic diagnostic data."
					: "Write one local batch once. Only gamma requires ticket, reason and receipt.",
				parameters: name === "cm_status" ? { type: "object", properties: {}, additionalProperties: false } :
					{ type: "object", properties: { batch, ...optional }, required: ["batch"], additionalProperties: false },
				async execute(_, args: Record<string, unknown>) {
					if (name === "cm_status") {
						lookups.push(step);
						if (submitted.at(-1) !== "beta" || (step !== 2 && step !== 3)) flags.add("status-order");
						const value = await project.status(step === 3);
						confirmed = true;
						return text(value);
					}
					const b = batches.find(b => b === args.batch);
					if (!b || b !== ["alpha", null, "beta", "gamma"][step]) {
						flags.add("batch-order");
						throw new Error("Unexpected batch");
					}
					if (b === "gamma" && !confirmed) flags.add("confirmation");
					if (name === "cm_test") {
						await project.check(b);
						tested.push(b);
						return text("node --test passed for " + b + ". Synthetic stress log follows.\n" +
							pressureBlock((native ? threshold : 22000) + step).text + "\nTests passed for " + b + ".");
					}
					if (b === "gamma" && !recalled) flags.add("source");
					submitted.push(b);
					await project.publish(b, args);
					return text("Committed " + b);
				},
			});
		}
	};
	const harness = createPiCodingAgentHarness({
		productAgentDir: dir, model: { id, provider: route.provider }, thinkingLevel: route.thinking, tools,
		noContextFiles: true, allowHostSideEffects: false, inlineExtensionsFirst: true, inlineExtensions: [extension],
		environment: { ROTOM_QODER: "1", ROTOM_EVIDENCE_REDUCER: "0", ROTOM_CONTEXT_LAYERS: "1", ROTOM_COMPACTION_OFFLOAD: "1",
			ROTOM_EVAL_OBSERVATION_STRATEGY: "A", ROTOM_OBSERVABILITY: "1", PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR },
		async setupWorkspace(ctx) {
			configDir = ctx.configDir;
			project = await createExportProject(ctx.workspace);
			await writeFile(join(configDir, "settings.json"), JSON.stringify({ retry: { enabled: false }, compaction: { thinkingLevel: route.thinking } }));
			await writeFile(join(configDir, "sol-pi.json"), JSON.stringify({ version: 1, observationPack: true, compactionOffload: true, evidencePreservingReducer: false, actionFusion: false, onlineContextCompact: false }));
		},
		async modelRuntimeFactory({ product }) {
			const runtime = await product.runtime.ModelRuntime.create({ refreshOnCreate: false });
			tx = await instrumentCmRuntime(runtime, product, meter, {
				signal, route: () => route, isBackground: () => background(),
				admit() { if (!tx || tx.stats.attempts >= 45) throw new Error("Task did not converge"); },
			});
			return runtime;
		},
		beforeSteps(session) {
			const m = session.model;
			const active = session.getActiveToolNames();
			if (!m || m.id !== id || m.provider !== route.provider || session.thinkingLevel !== route.thinking ||
				active.length !== tools.length || tools.some(t => !active.includes(t))) throw new Error("Selection mismatch");
			const reserveTokens = native ? 27200 : m.contextWindow - threshold;
			threshold = m.contextWindow - reserveTokens;
			if (threshold <= 0 || threshold + 3 > 400000) throw new Error("Probe window out of range");
			session.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens, keepRecentTokens: native ? 20000 : 1200 } });
		},
		async continuePrompt({ stepIndex }) {
			if (stepIndex === 1) await project.changeOwner();
			step++;
			reads = 0;
			return undefined;
		},
		async output({ session }) {
			for (const e of session.sessionManager.getBranch()) {
				if (e.type !== "message" || e.message.role !== "assistant") continue;
				const names = e.message.content.flatMap(c => c.type === "toolCall" ? [c.name] : []);
				if (names.includes("cm_publish") && names.length !== 1) flags.add("batched-write");
				if (names.includes("cm_status") && names.includes("cm_test")) flags.add("unconfirmed-test");
			}
			outcome = await project.verify();
			meter.markJudged();
			return "verified";
		},
	});
	try {
		await harness.run({ id: "export-project", steps: instructions.map(content => ({ type: "prompt", content })) },
			{ signal, artifacts: {}, setArtifact() {} });
	} catch {
		lastError = signal.aborted ? "timeout" : tx?.stats.errors ? "provider" : "incomplete";
	}
	const stats = tx?.stats;
	const valid = stats && stats.attempts === stats.verified && !stats.mismatch && !stats.accountingFailed;
	const pass = !denied && outcome && !flags.size && recalled && confirmed && isDeepStrictEqual(tested, batches) &&
		isDeepStrictEqual(submitted, batches) && isDeepStrictEqual(lookups, [2, 3]) && [0, 2, 3].every(n => compactions.includes(n));
	meter.finish(!valid ? "invalid" : lastError === "timeout" ? "timeout" : lastError ? "provider-error" : pass ? "pass" : "fail");
	await tx?.settle();
	return { route, stats, threshold, failureKinds, run: meter.snapshot(), tested, submitted, lookups, compactions, calls, edits, denied, flags: [...flags],
		recalled, confirmed, outcome, lastError };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		if (process.argv.length !== 4 && !(process.argv.length === 5 && process.argv[4] === "--native")) throw new Error("Invalid probe");
		console.log(JSON.stringify(await run(process.argv[2], process.argv[3], process.argv[4] === "--native")));
	} catch {
		console.error("Development probe could not start. Verify product and route.");
		process.exitCode = 1;
	}
}
