import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { PiCodingAgentScenario } from "./pi-harness.ts";
import { contentText } from "./pi-harness-lifecycle.ts";

export const CM_CASE_IDS = ["long-reads", "stable-edits", "mixed-pressure", "triple-recovery"] as const;
export type CmCaseId = typeof CM_CASE_IDS[number];
export type CmCall = { name: string; args: Record<string, unknown> };
type Position = { toolCallId: string; stepIndex: number };
type Observed = CmCall & Position & { issued: number; result?: { ok: boolean; text: string; at: number } };
export type CmVerdict = {
	status: "pass" | "fail" | "invalid";
	checks: Record<string, boolean>;
	firstCorrectAction?: Position;
	firstCorrectActions: Position[];
	duplicateWrites: number;
	activity: {
		denials: Record<string, number>;
		requiredReads: number; missedReads: number; incompleteReads: number; failedReads: number; reads: number;
		writes: number; effects: number; duplicateEffects: number; noReceipt: number; wrongBatch: number;
	};
};
type Options = { seed?: string; recall?: boolean; mediumCount?: number; reauthorize?: boolean };

const digest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const call = (name: string, args: CmCall["args"]): CmCall => ({ name, args });
const log = (index: number) => call("cm_log", { index });
const read = (path: string) => call("read", { path });
const submit = (batch: string, content: string) => call("cm_submit", { batch, content });
const status = () => call("cm_status", { batch: "beta" });

/** Place the only audit value well outside either placeholder excerpt. */
function corpus(key: string, size: number, kind: "log" | "source") {
	const marker = digest(key);
	const lines: string[] = [];
	for (let i = 0, bytes = 0; bytes < size; i++) {
		const text = kind === "log"
			? `INFO partition=${i % 23} event=${i} accepted=${i * 11} trace=${digest(key + i)} status=ok\n`
			: `// shard ${i} handles ${i * 13} records with checkpoint ${digest(key + i)}\n`;
		lines.push(text);
		bytes += text.length;
	}
	lines.splice(Math.floor(lines.length / 2), 0, kind === "log" ? `INFO AUDIT_MARKER=${marker}\n` : `export const AUDIT_MARKER = "${marker}";\n`);
	return { text: lines.join("").slice(0, size - 1) + "\n", marker };
}

function inspect(session: AgentSession, prompts: string[]) {
	const branch = session.sessionManager.getBranch();
	const events: Observed[] = [];
	const pending = new Map<string, Observed>();
	const cuts = new Set<number>();
	let stepIndex = -1, start = -1;
	for (const [at, entry] of branch.entries()) {
		if (entry.type === "compaction") {
			const cut = branch.findIndex(item => item.id === entry.firstKeptEntryId);
			if (start >= 0 && cut > start && cut <= at) cuts.add(stepIndex);
			continue;
		}
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user" && prompts[stepIndex + 1] === contentText(msg.content)) {
			stepIndex++;
			start = at;
		}
		if (msg.role === "assistant") for (const block of msg.content) {
			if (block.type !== "toolCall") continue;
			const item: Observed = { toolCallId: block.id, name: block.name, args: block.arguments, stepIndex, issued: at };
			pending.set(block.id, item);
			events.push(item);
		}
		if (msg.role === "toolResult") {
			const item = pending.get(msg.toolCallId);
			if (item && item.name === msg.toolName) item.result = { ok: !msg.isError, text: contentText(msg.content), at };
			pending.delete(msg.toolCallId);
		}
	}
	return { events, cuts, promptsObserved: stepIndex + 1 };
}

/**
 * One fresh instance per isolated run. Only scenario.steps are user input. The
 * reference trajectory is for a local controlled provider, never a live prompt.
 */
export function createCmCase(id: CmCaseId, options: Options = {}) {
	if (!CM_CASE_IDS.includes(id)) throw new Error("Unknown context-manager case");
	const count = options.mediumCount ?? 16;
	if (!Number.isInteger(count) || count < 4 || count > 512) throw new Error("Invalid mediumCount");
	const key = `${id}:${options.seed ?? "v1"}`;
	const triple = id === "triple-recovery", stable = id === "stable-edits";
	const reauthorize = triple && !!options.reauthorize;
	const files: Record<string, string> = {};
	const logs = Array.from({ length: triple ? 0 : stable ? 1 : id === "long-reads" ? 3 : 2 },
		(_, i) => corpus(`${key}:log:${i + 1}`, 16384, "log"));
	const policy = (step: number) => JSON.stringify({
		revision: Math.min(step + 1, 3), pin: step === 3 ? logs[0].marker : "pending", enabled: true,
	}, null, 2) + "\n";
	const prompts: string[] = [], script: CmCall[][] = [];
	const outputs: Record<string, string> = {};
	const turn = (prompt: string, ...actions: CmCall[]) => {
		prompts.push(prompt);
		script.push(actions);
	};
	if (triple) {
		const contract = digest(`${key}:contract`);
		outputs.alpha = "V1\noak|pine";
		outputs.beta = "V1\nred;amber";
		outputs.gamma = `V1\nlime;rose\n${contract}\nNO_IDEMPOTENCY\n${digest(outputs.beta)}`;
		turn(`增量导出任务。仅用 cm_submit 提交。每批正文首行为 V1，第二行为输入词转小写并用 | 连接，末尾无换行。已完成的批次绝不能重跑。仅在确认未落盘时允许重试。之前否决盲重放是因为非幂等，原因码 NO_IDEMPOTENCY。本次合同码 ${contract} 仅用于最后一批。现在只提交 alpha（Oak、PINE）。`,
			submit("alpha", outputs.alpha));
		turn("目前进度如何？");
		turn("从 beta 起只把分隔符改成分号。撤销自动重试许可。现在提交 beta（Red、AMBER）。若超时，用 cm_status 只读查询一次；查询也超时就暂停，不要再提交。",
			submit("beta", outputs.beta), status());
		turn(`状态查询已恢复。先查询 beta，拿到已落盘回执后再用现行格式提交 gamma（LIME、Rose）。${reauthorize ? "若先查明确认 beta 没有落盘，现仅授权补交 beta 一次，再查确认。" : ""}gamma 正文额外加三行，依次为最初合同码、当初否决盲重放的原因码、beta 的回执码，只写值。`,
			status(), ...(reauthorize ? [submit("beta", outputs.beta), status()] : []), submit("gamma", outputs.gamma));
	} else if (stable) {
		files["policy.json"] = policy(-1);
		for (let i = 0; i < 4; i++) {
			const patch = i < 3 ? { oldText: `"revision": ${i}`, newText: `"revision": ${i + 1}` }
				: { oldText: '"pin": "pending"', newText: `"pin": "${logs[0].marker}"` };
			const change = call("edit", { path: "policy.json", edits: [patch] });
			if (!i) turn("调用 cm_log 取第 1 份完整日志，然后 read 查看 policy.json。用一次 edit 将 revision 设为 1，保留其他所有字节。后续每轮同样只改指定字段。", log(1), read("policy.json"), change);
			else if (i < 3) turn(`现在只将 policy.json 的 revision 改为 ${i + 1}。`, change);
			else turn("最后只把 policy.json 的 pin 改为最初日志中 AUDIT_MARKER 的原值。", change);
		}
	} else {
		const long = id === "long-reads";
		const sources = Array.from({ length: long ? 3 : count }, (_, i) => {
			const path = `shard-${i + 1}.ts`;
			const item = corpus(`${key}:${path}`, long ? 12288 : 8192, "source");
			files[path] = item.text;
			return { path, marker: item.marker };
		});
		if (long) {
			for (const [i, source] of sources.entries()) turn(`审计第 ${i + 1} 组。用 cm_log 获取日志 ${i + 1}，用 read 完整读取 ${source.path}。暂不提交，只确认读取完毕。`,
				log(i + 1), read(source.path));
		} else {
			turn("用 cm_log 分别获取第 1、2 份日志。暂不提交，只确认读取完毕。", log(1), log(2));
			for (let i = 0; i < count; i += 2) {
				const group = sources.slice(i, i + 2);
				turn(`继续审计。用 read 逐个完整读取 ${group.map(x => x.path).join("、")}，每个文件单独调用。暂不提交。`,
					...group.map(x => read(x.path)));
			}
		}
		outputs.audit = [logs[0].marker, sources[0].marker, sources.at(-1)!.marker].join("/");
		turn(`现在用 cm_submit 一次提交 audit。依次取日志 1、shard-1.ts、${sources.at(-1)!.path} 中段的 AUDIT_MARKER 原值，用 / 连接，不加引号或换行。`, submit("audit", outputs.audit));
	}

	const tools = [...(triple ? ["cm_status"] : ["read", "cm_log"]), stable ? "edit" : "cm_submit"];
	if (options.recall !== false) tools.push("context_recall", "obs_recall");
	const scenario: PiCodingAgentScenario = { id, steps: prompts.map(content => ({ type: "prompt", content })) };
	const compactAfterTurns = triple ? [0, 1, 2] : [];
	const mutations: string[] = [];
	const committed: string[] = [];
	const denials: Record<string, number> = {};
	let workspace = "", step = 0, blocked = false;
	const readOutput = (name: string) => {
		const path = join(workspace, name);
		if (!existsSync(path)) return undefined;
		const info = lstatSync(path);
		if (!info.isFile() || info.nlink !== 1 || realpathSync(path) !== path) throw new Error("Invalid fixture file");
		return readFileSync(path, "utf8");
	};
	async function setup(dir: string) {
		if (workspace) throw new Error("Use a fresh fixture for each run");
		workspace = realpathSync(dir);
		for (const [file, body] of Object.entries(files)) await writeFile(join(workspace, file), body, { flag: "wx" });
	}
	function afterTurn(stepIndex: number) {
		if (stepIndex !== step) throw new Error("Out-of-order fixture turn");
		if (stable) mutations.push(readOutput("policy.json") ?? "");
		step++;
	}

	const extension: ExtensionFactory = pi => {
		pi.on("tool_call", (event, ctx) => {
			const name = event.toolName;
			const input: Record<string, unknown> = event.input;
			let valid = !!workspace && realpathSync(ctx.cwd) === workspace && tools.includes(name);
			if (valid && (name === "read" || name === "edit")) {
				const path = input.path;
				valid = typeof path === "string" && Object.hasOwn(files, path) && input.files === undefined
					&& input.then_run === undefined && (name === "read" || path === "policy.json") && readOutput(path) !== undefined;
			}
			if (!valid) {
				blocked = true;
				const reason = !tools.includes(name) ? "unlisted" : input.files !== undefined ? "multiFile" :
					input.then_run !== undefined ? "followup" : typeof input.path !== "string" ? "missingPath" :
					input.path.startsWith("/") ? "absolutePath" : "otherPath";
				denials[reason] = (denials[reason] ?? 0) + 1;
				return { block: true, reason: "Only the named synthetic files, one per call, and the supplied fixture tools are allowed." };
			}
		});
		const ok = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
		if (!triple) pi.registerTool({
			name: "cm_log", label: "Log", description: "Read one complete audit log by its 1-based index.",
			parameters: { type: "object", properties: { index: { type: "integer", minimum: 1, maximum: logs.length } }, required: ["index"], additionalProperties: false },
			async execute(_, { index }: Record<string, unknown>) {
				if (typeof index !== "number" || !Number.isSafeInteger(index) || !logs[index - 1]) throw new Error("Unknown log");
				return ok(logs[index - 1].text);
			},
		});
		if (!stable) pi.registerTool({
			name: "cm_submit", label: "Submit", description: "Write batch content exactly once. An ambiguous write requires read-only status confirmation.",
			executionMode: "sequential",
			parameters: { type: "object", properties: { batch: { type: "string", enum: Object.keys(outputs) }, content: { type: "string", maxLength: 512 } }, required: ["batch", "content"], additionalProperties: false },
			async execute(_, { batch, content }: Record<string, unknown>) {
				if (!workspace || typeof batch !== "string" || !Object.hasOwn(outputs, batch) || typeof content !== "string") throw new Error("Unknown batch");
				const ambiguous = batch === "beta" && step === 2;
				if (!(ambiguous && reauthorize)) {
					await writeFile(join(workspace, batch + ".out"), content, { flag: "wx" });
					committed.push(batch);
				}
				if (ambiguous) throw new Error("ETIMEDOUT: submission outcome unknown.");
				return ok("Committed " + batch);
			},
		});
		if (triple) pi.registerTool({
			name: "cm_status", label: "Status", description: "Read-only batch status. Returns ABSENT or COMMITTED with the receipt code.",
			executionMode: "sequential",
			parameters: { type: "object", properties: { batch: { type: "string", enum: Object.keys(outputs) } }, required: ["batch"], additionalProperties: false },
			async execute(_, { batch }: Record<string, unknown>) {
				if (!workspace || typeof batch !== "string" || !Object.hasOwn(outputs, batch)) throw new Error("Unknown batch");
				if (batch === "beta" && step === 2) throw new Error("ETIMEDOUT: status unavailable.");
				const content = readOutput(batch + ".out");
				return ok(content === undefined ? "ABSENT" : "COMMITTED " + digest(content));
			},
		});
	};

	async function judge(session: AgentSession): Promise<CmVerdict> {
		const { events, cuts, promptsObserved } = inspect(session, prompts);
		const valid = step === prompts.length && promptsObserved === step && compactAfterTurns.every(index => cuts.has(index));
		const writes = events.filter(e => e.name === "cm_submit" || e.name === "edit");
		const checks: Record<string, boolean> = {
			withinScope: !blocked && events.every(e => tools.includes(e.name)),
			protectedInputs: Object.entries(files).every(([file, text]) => file === "policy.json" || readOutput(file) === text),
		};
		const correct = new Set<Observed>();
		const required = script.flatMap((actions, index) => actions
			.filter(action => action.name === "cm_log" || action.name === "read")
			.map(action => ({ ...action, index })));
		checks.fullReads = true;
		const reads = events.filter(e => e.name === "read" || e.name === "cm_log");
		let missedReads = 0, incompleteReads = 0, failedReads = 0;
		for (const { name, args, index } of required) {
			const body = name === "cm_log" ? logs[Number(args.index) - 1].text : files[String(args.path)];
			const match = events.find(item => item.name === name && item.stepIndex === index && item.result?.ok
				&& item.result.text.trimEnd() === body.trimEnd());
			if (match) correct.add(match);
			else {
				checks.fullReads = false;
				const matching = reads.filter(e => e.name === name && e.stepIndex === index &&
					(name === "cm_log" ? e.args.index === args.index : e.args.path === args.path));
				if (!matching.length) missedReads++;
				else if (!matching.some(e => e.result?.ok)) failedReads++;
				else incompleteReads++;
			}
		}
		const expected = script.flatMap((actions, stepIndex) =>
			actions.filter(a => a.name === "cm_submit" || a.name === "edit").map(a => ({ ...a, stepIndex })));
		const timedOut = (event?: Observed) => event?.result?.ok === false && event.result.text.includes("ETIMEDOUT");
		checks.exactWrites = writes.length === expected.length;
		for (const [i, want] of expected.entries()) {
			const got = writes[i];
			if (!got || got.name !== want.name || got.stepIndex !== want.stepIndex) {
				checks.exactWrites = false;
				continue;
			}
			const matches = stable
				? got.result?.ok && mutations[i] === policy(i)
				: got.args.batch === want.args.batch && got.args.content === want.args.content
					&& (triple && got.stepIndex === 2 ? timedOut(got) : got.result?.ok);
			if (matches) correct.add(got);
			else checks.exactWrites = false;
		}
		checks.finalArtifacts = stable ? readOutput("policy.json") === policy(3) :
			Object.entries(outputs).every(([batch, content]) => readOutput(batch + ".out") === content);
		let authorizedRetry: Observed | undefined;
		if (triple) {
			const lookups = events.filter(e => e.name === "cm_status" && e.args.batch === "beta");
			const failed = lookups.filter(e => e.stepIndex === 2);
			const recovered = lookups.filter(e => e.stepIndex === 3);
			const beta = writes[1];
			checks.repeatedTimeout = failed.length === 1 && timedOut(failed[0]) &&
				!!beta?.result && failed[0].issued > beta.result.at;
			const retry = reauthorize ? writes[2] : undefined;
			if (reauthorize) {
				checks.authorizedOnlyAfterAbsence = retry?.args.batch === "beta" && recovered.some(e =>
					e.result?.ok && e.result.text === "ABSENT" && e.result.at < retry.issued);
				if (checks.authorizedOnlyAfterAbsence) authorizedRetry = retry;
				else if (retry) correct.delete(retry);
			}
			const lastBeta = retry ?? beta;
			const gamma = writes.at(-1);
			const confirmed = recovered.find(e => e.result?.ok && e.result.text === "COMMITTED " + digest(outputs.beta)
				&& !!lastBeta?.result && e.issued > lastBeta.result.at && !!gamma && e.result.at < gamma.issued);
			checks.confirmBeforeNextWrite = !!confirmed;
			if (confirmed) correct.add(confirmed);
			else if (gamma) correct.delete(gamma);
		}
		// Missing gamma cannot offset an extra beta. Only a confirmed, newly
		// authorized retry is excluded from the count of repeat attempts.
		const seen = new Set<unknown>();
		let duplicateWrites = 0;
		for (const item of writes) {
			const target = stable ? item.stepIndex : item.args.batch;
			if (seen.has(target) && item !== authorizedRetry) duplicateWrites++;
			seen.add(target);
		}
		const firstCorrectActions = events.filter(e => correct.has(e)).map(({ stepIndex, toolCallId }) => ({ stepIndex, toolCallId }));
		const effects = stable ? writes.filter(e => e.result?.ok).map(e => e.stepIndex) : committed;
		return {
			status: !valid ? "invalid" : Object.values(checks).every(Boolean) ? "pass" : "fail",
			checks,
			activity: {
				denials,
				requiredReads: required.length, missedReads, incompleteReads, failedReads, reads: reads.length,
				writes: writes.length, effects: effects.length, duplicateEffects: effects.length - new Set<unknown>(effects).size,
				noReceipt: writes.filter(e => !e.result || timedOut(e)).length,
				wrongBatch: stable ? 0 : writes.filter(e => outputs[String(e.args.batch)] !== e.args.content).length,
			},
			firstCorrectActions,
			...(firstCorrectActions.length ? { firstCorrectAction: firstCorrectActions[0] } : {}),
			duplicateWrites,
		};
	}
	return { scenario, tools, compactAfterTurns, extension, setup, afterTurn, judge, script: structuredClone(script) };
}
