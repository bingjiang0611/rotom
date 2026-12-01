/**
 * The model-judged correction signal (docs/agent/correction-classifier-design-2026-11-30.md).
 *
 * Keyword matching rarely misfires since 2026-11-30 but misses corrections written as neutral
 * review lists. This asks qoder/dfmodel, once per message and classifier version, whether a user
 * message that follows a finished reply corrects that reply. Only the message head and the reply
 * tail are sent. Results stay in a private cache; nothing here reaches Git.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TurnCandidate } from "./harvest.ts";

export const CLASSIFIER_MODEL = { provider: "qoder", model: "dfmodel" } as const;

export const KINDS = ["correction", "new_task", "constraint", "question", "answer", "paste", "other"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * The rubric copies the labeling standard of docs/agent/correction-detector-labels-2026-11-30.md,
 * with rewritten examples only, so the model and the human labels judge by the same rule.
 */
export const CLASSIFIER_RUBRIC = `你是标注员。判断用户这条消息是否在纠正 AI 助手上一轮的工作。

纠正：指出上一轮做错了、没做完、理解错了、给出的修复没有生效，或要求撤回、重做。用编号清单列出的返工意见、指出与上一轮报告相反之处，也算纠正。
判断只看用户是否在否定上一轮已经做的工作，不看语气是否严厉。以下都算纠正：
- 要求修改、补充或重做上一轮已交付的内容，包括通过引用审查意见、核验意见来转达这个要求，以及要求去掉上一轮自己加进产物里的界面元素、段落或额外步骤；
- 用编号逐条报告某处不能用了、还是不行、结果不对；
- 指出助手方案里的前提或事实不对。
不是纠正：
- new_task：提出新需求或下一个任务；
- constraint：认可上一轮之后，为后续步骤追加约束；
- question：提问、排障询问、表示还没理解；
- answer：回答助手的提问，或在助手给出的选项中做选择；
- paste：粘贴或引用的文本；
- other：其它。

判为不是纠正时最常混淆的三处：
- 用户报告状态、解除阻塞（例如“那个服务可以用了”“装好了”），算 other；
- 编号清单本身不是纠正的信号：用编号逐条回答助手的提问、在选项里做选择、排列下一步要做的事，算 answer 或 new_task；
- 助手上一轮自己已经说明“未完成、受限制、需要你决定”，用户接着说继续、完成它、去掉这个限制、换台机器或换个环境重跑一遍，算 new_task。

例子（均为改写，不是真实对话）：
- “按你刚才改完的版本重开终端试了，还是不行，还是报同样的连接超时。” → correction
- “第一批已核验：第 2、3 项通过，第 1 项需修改。按核验意见改掉把草稿订单误计为已退款的问题，并补单元测试。” → correction
- “我的意思是我本机现在的时区和语言配置值是什么。” → correction
- “重开终端又试了一遍：第 1 项还是发不出去，第 2 项在下拉框里看不到那几个选项。” → correction
- “1. 目标分支用 fix/abc；2. 需要；3. 可以，按这个来。” → answer
- “为什么不直接用分页游标来做增量同步呢？” → question
- “这一步没问题，后面都在网页端走审批合并，不要再用命令行跳过评审流程了。” → constraint
- “问题 1 选「其他」，改按现成接口来。” → answer

只输出一个 JSON 对象，不要输出别的内容：
{"correction": true 或 false, "kind": "correction|new_task|constraint|question|answer|paste|other", "confidence": 0 到 1 之间的数}`;

/** Model plus rubric: a change to either retires every cached verdict. */
export const CLASSIFIER_VERSION = createHash("sha256").update(`${CLASSIFIER_MODEL.provider}/${CLASSIFIER_MODEL.model}\n${CLASSIFIER_RUBRIC}`).digest("hex").slice(0, 12);

export function classifierInput(candidate: Pick<TurnCandidate, "user" | "assistant">): string {
	return `【上一轮助手回复的结尾】\n${candidate.assistant.slice(-1200)}\n\n【用户这条消息】\n${candidate.user.slice(0, 1500)}`;
}

export type Verdict = { correction: boolean; kind: Kind; confidence: number };

/** The first JSON object in the reply, checked field by field; anything else is no verdict. */
export function parseVerdict(reply: string): Verdict | undefined {
	const start = reply.indexOf("{");
	const end = reply.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	let value: { correction?: unknown; kind?: unknown; confidence?: unknown };
	try {
		value = JSON.parse(reply.slice(start, end + 1)) as typeof value;
	} catch {
		return undefined;
	}
	if (typeof value.correction !== "boolean" || !KINDS.includes(value.kind as Kind)) return undefined;
	const confidence = typeof value.confidence === "number" && value.confidence >= 0 && value.confidence <= 1 ? value.confidence : undefined;
	if (confidence === undefined) return undefined;
	// A kind that contradicts the flag is no verdict rather than a guess at which half is right.
	if (value.correction !== (value.kind === "correction")) return undefined;
	return { correction: value.correction, kind: value.kind as Kind, confidence };
}

export type CacheEntry = { id: string; version: string } & Verdict;

export function readCache(path: string, version = CLASSIFIER_VERSION): Map<string, CacheEntry> {
	const cache = new Map<string, CacheEntry>();
	if (!existsSync(path)) return cache;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line) as CacheEntry;
		if (entry.version === version) cache.set(entry.id, entry);
	}
	return cache;
}

function appendCache(path: string, entry: CacheEntry): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

/** One model call: rubric as system prompt, the input as the message; resolves to the raw reply. */
export type Complete = (system: string, input: string) => Promise<string>;

/** Calls that may fail, with no reply at all, before judging stops instead of marking everything unknown. */
export const FAIL_FAST_CALLS = 8;

export type ClassifyResult = { verdicts: Map<string, Verdict>; cached: number; called: number; unknown: number; skipped: number };

/**
 * Judges each candidate once per version: cached verdicts are reused, at most `limit` new calls are
 * made, `concurrency` at a time, and a failed or unparsable call is retried once and then left
 * unknown, uncached, so the next run tries it again.
 */
export async function classifyAll(candidates: readonly TurnCandidate[], options: { cachePath: string; complete: Complete; limit?: number; concurrency?: number; version?: string }): Promise<ClassifyResult> {
	const version = options.version ?? CLASSIFIER_VERSION;
	const cache = readCache(options.cachePath, version);
	const result: ClassifyResult = { verdicts: new Map(), cached: 0, called: 0, unknown: 0, skipped: 0 };
	const todo: TurnCandidate[] = [];
	for (const candidate of candidates) {
		const id = `${candidate.sessionId}:${candidate.entryId}`;
		const hit = cache.get(id);
		if (hit) {
			result.verdicts.set(id, { correction: hit.correction, kind: hit.kind, confidence: hit.confidence });
			result.cached++;
		} else todo.push(candidate);
	}
	const limit = options.limit ?? Number.POSITIVE_INFINITY;
	const queue = todo.slice(0, limit);
	result.skipped = todo.length - queue.length;
	// A launcher that cannot start fails every call the same way; judging on would only report every
	// message unknown. Stop once that many calls have failed and none has returned a reply.
	let replied = 0;
	let failed: unknown;
	let failures = 0;
	const worker = async () => {
		for (let candidate = queue.shift(); candidate; candidate = queue.shift()) {
			if (replied === 0 && failures >= FAIL_FAST_CALLS) break;
			const id = `${candidate.sessionId}:${candidate.entryId}`;
			let verdict: Verdict | undefined;
			for (let attempt = 0; attempt < 2 && !verdict; attempt++) {
				result.called++;
				verdict = await options.complete(CLASSIFIER_RUBRIC, classifierInput(candidate)).then(
					(reply) => (replied++, parseVerdict(reply)),
					(error: unknown) => {
						failures++;
						failed ??= error;
						return undefined;
					},
				);
			}
			if (!verdict) {
				result.unknown++;
				continue;
			}
			result.verdicts.set(id, verdict);
			appendCache(options.cachePath, { id, version, ...verdict });
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, 8)) }, worker));
	if (replied === 0 && failures >= FAIL_FAST_CALLS) throw new Error(`classifier: the first ${failures} model calls all failed and none replied, so judging stopped: ${failed instanceof Error ? failed.message : String(failed)}`);
	return result;
}

/** Verdicts the triage queue takes: a correction judged with at least this confidence. */
export const QUEUE_CONFIDENCE = 0.7;
