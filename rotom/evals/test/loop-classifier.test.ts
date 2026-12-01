/**
 * The model-judged correction signal without a model: a scripted `complete` stands in for
 * qoder/dfmodel, so these tests pin parsing, caching, limits, retries and how verdicts reach the
 * harvest, not whether any model judges well. That is what classify-check measures on labels.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLASSIFIER_RUBRIC, CLASSIFIER_VERSION, classifierInput, classifyAll, parseVerdict, readCache, type Complete, FAIL_FAST_CALLS } from "../src/loop/classifier.ts";
import { launcherArgs } from "../src/loop/classifier-cli.ts";
import { analyzeSession, createHarvestShared, type TurnCandidate } from "../src/loop/harvest.ts";
import { harvest } from "../src/loop/harvest-run.ts";
import { checkClassifier } from "../src/loop/label-check.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function scratch() {
	const root = await mkdtemp(join(tmpdir(), "loop-classifier-"));
	roots.push(root);
	return root;
}

let counter = 0;
const session = (lines: Record<string, unknown>[]) => [JSON.stringify({ type: "session", version: 3, id: "s-1", timestamp: "2026-11-03T10:00:00.000Z", cwd: "/work/app" }), ...lines.map((line) => JSON.stringify(line))];
function chain(messages: Record<string, unknown>[]) {
	let parentId: string | null = null;
	return messages.map((message) => {
		const id = `e${++counter}`;
		const entry = { type: "message", id, parentId, timestamp: `2026-11-03T10:${String(counter % 60).padStart(2, "0")}:00.000Z`, message };
		parentId = id;
		return entry;
	});
}
const user = (text: string) => ({ role: "user", content: text, timestamp: 0 });
const reply = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason, provider: "qoder", model: "dfmodel", timestamp: 0 });
const candidate = (entryId: string, user = "第 1 项需修改"): TurnCandidate => ({ sessionId: "s-1", entryId, timestamp: "2026-11-03T10:00:00.000Z", user, assistant: "已完成", keyword: false, model: "qoder/dfmodel" });
const yes = '{"correction": true, "kind": "correction", "confidence": 0.9}';
const no = '{"correction": false, "kind": "question", "confidence": 0.8}';

describe("verdict parsing", () => {
	it("reads the first JSON object, in a fence or after prose", () => {
		expect(parseVerdict(yes)).toEqual({ correction: true, kind: "correction", confidence: 0.9 });
		expect(parseVerdict(`判断如下：\n\`\`\`json\n${no}\n\`\`\``)).toEqual({ correction: false, kind: "question", confidence: 0.8 });
	});

	it("gives no verdict for anything it cannot trust", () => {
		for (const reply of ["", "是纠正", '{"correction": "yes", "kind": "correction", "confidence": 0.9}', '{"correction": true, "kind": "maybe", "confidence": 0.9}', '{"correction": true, "kind": "correction", "confidence": 1.5}', '{"correction": true, "kind": "question", "confidence": 0.9}', '{"correction": true, "kind": "correction"']) {
			expect(parseVerdict(reply), reply).toBeUndefined();
		}
	});

	it("sends the reply's tail and the message's head, never more", () => {
		const input = classifierInput({ assistant: `${"前".repeat(2000)}结论`, user: `开头${"后".repeat(2000)}` });
		expect(input).toContain("结论");
		expect(input).toContain("开头");
		expect(input.length).toBeLessThan(1200 + 1500 + 40);
		expect(CLASSIFIER_RUBRIC).toContain("编号清单");
		expect(CLASSIFIER_VERSION).toMatch(/^[0-9a-f]{12}$/u);
	});

	it("calls the product with no tools, no session and the rubric as the system prompt", () => {
		const args = launcherArgs("RUBRIC", "INPUT");
		expect(args.slice(0, 5)).toEqual(["--print", "--no-session", "--no-tools", "--no-skills", "--no-context-files"]);
		expect(args).toEqual(expect.arrayContaining(["--system-prompt", "RUBRIC", "--provider", "qoder", "--model", "dfmodel"]));
		expect(args.at(-1)).toBe("INPUT");
	});
});

describe("classifyAll", () => {
	it("judges each message once per version, caps new calls, and keeps failures uncached", async () => {
		const cachePath = join(await scratch(), "classifier", "cache.jsonl");
		const calls: string[] = [];
		let inFlight = 0;
		let peak = 0;
		const complete: Complete = async (_system, input) => {
			calls.push(input);
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight--;
			if (input.includes("坏")) throw new Error("provider error");
			return input.includes("需修改") ? yes : no;
		};
		const candidates = [candidate("e1"), candidate("e2", "为什么不用游标？"), candidate("e3", "坏掉的请求"), candidate("e4"), candidate("e5")];
		const first = await classifyAll(candidates, { cachePath, complete, limit: 4, concurrency: 2 });
		expect(peak).toBeLessThanOrEqual(2);
		expect(first).toMatchObject({ cached: 0, unknown: 1, skipped: 1 });
		// The failing message was tried twice; every other one once.
		expect(first.called).toBe(5);
		expect([...first.verdicts.keys()].sort()).toEqual(["s-1:e1", "s-1:e2", "s-1:e4"]);
		expect(readCache(cachePath).size).toBe(3);

		calls.length = 0;
		const second = await classifyAll(candidates, { cachePath, complete });
		expect(second).toMatchObject({ cached: 3, unknown: 1, skipped: 0 });
		expect(calls.filter((input) => input.includes("坏"))).toHaveLength(2);
		expect(second.verdicts.get("s-1:e5")?.correction).toBe(true);

		// A new rubric or model retires the cache.
		expect(readCache(cachePath, "000000000000").size).toBe(0);
	});

	it("stops when no call ever replies instead of marking every message unknown", async () => {
		const cachePath = join(await scratch(), "classifier", "cache.jsonl");
		let calls = 0;
		const complete: Complete = async () => {
			calls++;
			throw new Error("launcher exited: missing runtime");
		};
		const candidates = Array.from({ length: 40 }, (_, index) => candidate(`f${index}`));
		await expect(classifyAll(candidates, { cachePath, complete, concurrency: 4 })).rejects.toThrow(/none replied.*missing runtime/u);
		expect(calls).toBeLessThanOrEqual(FAIL_FAST_CALLS + 8);
		expect(readCache(cachePath).size).toBe(0);
	});
});

describe("candidates and the harvest", () => {
	it("collects only new messages after a finished reply, without injected text or bare continues", () => {
		const shared = { ...createHarvestShared(), turnCandidates: [] as TurnCandidate[] };
		analyzeSession(session(chain([user("做一个导出"), reply("做完了"), user("第 1 项需修改：日期格式不对"), reply("中途出错", "error"), user("再试一次"), reply("好了"), user("继续"), reply("好"), user("The user explicitly resumed the paused /goal. Continue.")])), { sessionFile: "/x.jsonl", excerpts: false, shared });
		expect(shared.turnCandidates.map((item) => [item.user, item.keyword])).toEqual([["第 1 项需修改：日期格式不对", false]]);
	});

	it("adds confident model-judged corrections beside the north star and writes ids only", async () => {
		const root = await scratch();
		const sessions = join(root, "sessions", "--work-app--");
		await mkdir(sessions, { recursive: true });
		await writeFile(join(sessions, "2026-11-03_s-1.jsonl"), `${session(chain([user("做一个导出"), reply("做完了"), user("第一批已核验：第 1 项需修改，按意见返工"), reply("改好了"), user("为什么不用游标？"), reply("可以")])).join("\n")}\n`);
		const complete: Complete = async (_system, input) => (input.includes("需修改") ? yes : no);
		const result = await harvest({ sessionsDir: join(root, "sessions"), outRoot: join(root, "loop"), since: new Date("2026-01-01T00:00:00Z"), now: new Date("2026-11-09T00:00:00Z"), excerpts: false, classify: { complete, cachePath: join(root, "loop", "classifier", "cache.jsonl") } });
		expect(result.incidents.filter((item) => item.kind === "user_correction_model").map((item) => item.detail.confidence)).toEqual([0.9]);
		// The keyword detector does not see this correction, and the north star is unchanged by the model.
		expect(result.incidents.some((item) => item.kind === "user_correction")).toBe(false);
		expect(result.sessions[0]?.interventions).toBe(0);
		const summary = JSON.parse(await readFile(join(result.outDir, "classify.json"), "utf8"));
		expect(summary).toMatchObject({ candidates: 2, called: 2, judgedCorrection: 1, confidentCorrection: 1 });
		const written = await readFile(join(result.outDir, "candidates.jsonl"), "utf8");
		expect(written).not.toContain("需修改");
		expect(written.trim().split("\n")).toHaveLength(2);
		// Narrowed to labeled messages, the others are listed but never sent.
		const sent: string[] = [];
		const narrowed = await harvest({ sessionsDir: join(root, "sessions"), outRoot: join(root, "loop2"), since: new Date("2026-01-01T00:00:00Z"), now: new Date("2026-11-09T00:00:00Z"), excerpts: false, classify: { complete: async (_s, input) => (sent.push(input), no), cachePath: join(root, "loop2", "cache.jsonl"), only: new Set(["none:none"]) } });
		expect(sent).toEqual([]);
		expect(JSON.parse(await readFile(join(narrowed.outDir, "classify.json"), "utf8"))).toMatchObject({ candidates: 2, called: 0 });
	});
});

describe("classify-check", () => {
	it("scores verdicts against labels and keeps unjudged labels apart", () => {
		const labels = [{ id: "s:1", label: "TP" as const }, { id: "s:2", label: "TP" as const }, { id: "s:3", label: "FP" as const }, { id: "s:4", label: "FP" as const }, { id: "s:5", label: "TP" as const }];
		const verdicts = new Map([["s:1", { correction: true }], ["s:2", { correction: false }], ["s:3", { correction: true }], ["s:4", { correction: false }]]);
		expect(checkClassifier(labels, verdicts)).toMatchObject({ judged: 4, notJudged: 1, labeledCorrections: 2, judgedCorrection: 2, truePositive: 1, recall: 0.5, precision: 0.5, missed: ["s:2"], falseHits: ["s:3"] });
	});

	it("reports the triage queue and the scores without boundary labels", () => {
		const labels = [
			{ id: "s:1", label: "TP" as const },
			{ id: "s:2", label: "FP" as const, subtype: "boundary" },
			{ id: "s:3", label: "FP" as const },
			{ id: "s:4", label: "TP" as const, subtype: "boundary" },
		];
		const verdicts = new Map([["s:1", { correction: true, confidence: 0.9 }], ["s:2", { correction: true, confidence: 0.8 }], ["s:3", { correction: true, confidence: 0.5 }], ["s:4", { correction: false, confidence: 0.6 }]]);
		const result = checkClassifier(labels, verdicts, 0.7);
		expect(result).toMatchObject({ recall: 0.5, precision: 1 / 3, queue: { judged: 2, truePositive: 1, precision: 0.5 }, withoutBoundary: { labels: 2, recall: 1, precision: 0.5 } });
	});
});
