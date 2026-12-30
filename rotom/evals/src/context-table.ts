/** Render aggregate statistics only. The inputs are the output of context-report.ts, never a session file. */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ARMS, type Arm, type aggregate, type analyze, cacheBounds, timing } from "./context-report.ts";
import { CM_CASE_IDS } from "./cm-cases.ts";

type Report = ReturnType<typeof analyze>;
type Group = ReturnType<typeof aggregate>;
type Value = number | null;
const fmt = (x: number, decimals = 2) => String(Number(x.toFixed(decimals)));
const sign = (n: number) => (n < 0 ? "−" : n > 0 ? "+" : "") + fmt(Math.abs(n));
const percent = (v: Value) => v === null ? "未知" : fmt(100 * v) + "%";
const proportion = (n: number, d: number) => d ? n + "/" + d + " " + percent(n / d) : "未知";
const labels: Record<Arm, string> = { A: "A", B: "B", C: "C", baseline: "旧版", final: "最终" };
const checkLabels = new Map([
	["deferred", "推迟"], ["cancelled", "取消"], ["failed", "失败"],
	["background", "摘要"], ["foreground", "摘要"], ["extension", "摘要"],
]);
const cases = { "long-reads": "连续长读", "stable-edits": "小步编辑", "mixed-pressure": "混合压力", "triple-recovery": "三次交接" };
const all = (g: Group) => g.metrics.all;
const hit = (a: ReturnType<typeof all>) => a.cacheHitRate !== null ? percent(a.cacheHitRate) :
	a.known.cacheHitRate === null ? "未知" : "未知 †" + percent(a.known.cacheHitRate);
const cost = (g: Group) => all(g).cost;
const priced = (g: Group) => priceText(all(g));
function priceText(a: ReturnType<typeof all>) {
	const mark = a.cost?.basis === "reported" ? "" : "估";
	if (a.cost) return mark + fmt(a.cost.amount, 6) + " " + a.cost.unit;
	const parts = Object.entries(a.subtotals).map(([unit, amount]) => fmt(amount, 6) + " " + unit);
	return parts.length ? "未知 †" + parts.join("，") : "未知";
}

export function showCount(n: Value, known: Value) {
	return n !== null ? fmt(n) : known === null ? "未知" : "未知 †" + fmt(known);
}
export function showLatency(d: ReturnType<typeof timing>, factor = 1) {
	if (!d.count) return "未知";
	const f = (n: number) => fmt(n / factor, factor === 1 ? 1 : 2);
	return f(d.median!) + " [" + f(d.min!) + "–" + f(d.max!) + "]" + (d.p95 === null ? "" : " P95 " + f(d.p95));
}
export function renderChange(before: Value, after: Value, rate = false) {
	if (before === null || after === null) return "未知";
	const delta = after - before;
	if (rate) return sign(delta * 100) + " pp";
	return sign(delta) + (before ? " (" + sign(delta / before * 100) + "%)" : "");
}
function row(...values: Array<number | string | null | undefined>) {
	return "| " + values.map(v => v == null ? "未知" : String(v).replaceAll("|", "∣")).join(" | ") + " |";
}
function title(...columns: string[]) {
	return "\n" + row(...columns) + "\n" + row(...columns.map(() => "---"));
}
function metricTable(groups: Record<Arm, Group>, attempts: Record<Arm, Group>) {
	const metric = (name: string, field: (g: Group) => Value, cell: (g: Group) => string, rate = false) => {
		const delta = (a: Arm, b: Arm) => {
			if (name === "模型调用总成本" && cost(groups[a])?.unit !== cost(groups[b])?.unit) return "不可比";
			return renderChange(field(groups[a]), field(groups[b]), rate);
		};
		return row(name, ...ARMS.map(arm => groups[arm].metrics.valid ? cell(groups[arm]) :
			attempts[arm].metrics.attempted ? "未配对" : "未运行"),
			delta("A", "B"), delta("A", "C"), delta("baseline", "final"));
	};
	return [
		title("全链路", "A", "B", "C", "旧版", "最终", "B−A", "C−A", "最终−旧版"),
		metric("缓存命中率", g => all(g).cacheHitRate, g => hit(all(g)), true),
		metric("非缓存输入总量", g => all(g).input, g => showCount(all(g).input, all(g).known.input)),
		metric("缓存输入总量", g => all(g).cacheRead, g => showCount(all(g).cacheRead, all(g).known.cacheRead)),
		metric("首 token 延迟 ms", g => all(g).ttftMs.median, g => showLatency(all(g).ttftMs)),
		metric("完整任务耗时 s", g => g.metrics.wallMs.median === null ? null : g.metrics.wallMs.median / 1000, g => showLatency(g.metrics.wallMs, 1000)),
		metric("模型调用总成本", g => cost(g)?.amount ?? null, priced),
		metric("任务正确率", g => g.metrics.correctness, g => proportion(g.metrics.passed, g.metrics.valid), true),
	];
}

function mainDeltas(groups: Record<Arm, Group>) {
	const pairs: [Arm, Arm][] = [["A", "B"], ["A", "C"], ["baseline", "final"]];
	return pairs.map(([a, b]) => {
		const x = groups[a].metrics.main, y = groups[b].metrics.main;
		return row(labels[b] + "−" + labels[a], renderChange(x.cacheHitRate, y.cacheHitRate, true),
			renderChange(x.input, y.input), renderChange(x.cacheRead, y.cacheRead),
			renderChange(x.totalInput, y.totalInput), renderChange(x.ttftMs.median, y.ttftMs.median),
			x.cost && y.cost && x.cost.unit === y.cost.unit ? renderChange(x.cost.amount, y.cost.amount) + " " + x.cost.unit : null);
	});
}

const counts = (...values: Value[]) => values.map(v => v ?? "未知").join("/");
const textCounts = (g: Record<string, Value>) => Object.entries(g).map(([k, v]) => k + " × " + (v ?? "未知")).join("，") || "无";
const groupRows = (groups: Record<Arm, Group>, fn: (label: string, group: Group) => string) =>
	ARMS.map(a => fn(labels[a], groups[a]));

export function renderReport(report: Report) {
	const { route, paired, all: attempts, versions, first, batch, span, window, repeats } = report.total;
	if (!route) throw new Error("No matrix records");
	const dates = span.map(t => new Date(t * 1000).toISOString().slice(0, 19).replace("T", " "));
	const when = dates.length ? "从 " + dates[0] + " 到 " + dates[1] + " UTC" : "未知";
	const delta = (label: string, p: typeof versions) => row(label, p.count, p.wins, p.losses,
		showLatency(p.wallDeltaMs, 1000), p.bothPassed, p.faster, showLatency(p.sameSuccessMs, 1000));
	const lines = [
		"# " + route.provider + "/" + route.id + " · " + route.thinking,
		"",
		"管理窗口 " + (window ?? "未知") + "。任务开始时间" + when + "。每组计划 " +
			(repeats * CM_CASE_IDS.length) + " 次。[共同设置、构建身份与判定规则](../cm-delivery-2026-12-30.md)。",
		"",
		"同场景、同重复号配对。A/B/C 同一构建，旧版与最终另跑。延迟为中位数 [最小–最大]，至少 20 个观测才列 P95。pp 表示百分点。† 后仅为有回执部分，缺失阻止计算全量和差值。",
		...metricTable(paired, attempts),
		title("配对方向", "有效对", "由错到对", "由对到错", "逐对耗时差 s", "两边都对", "其中变快", "均正确时差 s"),
		delta("B−A", first), delta("C−A", batch), delta("最终−旧版", versions),
		"",
		"## 配对请求",
		"",
		"总输入已包含读写缓存。普通输入和写入相加得到全部未命中量。摊销取全部配对任务用量除以通过数。无正文的工具轮不参与正文等待。",
		title("组", "总输入回执", "总输入", "缓存明细", "写入", "全部未命中", "输出回执", "输出", "每成功任务输入", "每成功任务成本"),
		...groupRows(paired, (label, g) => {
			const a = all(g);
			return row(label, a.totalCovered + "/" + a.attempts, showCount(a.totalInput, a.known.totalInput),
				a.covered + "/" + a.attempts, showCount(a.cacheWrite, a.known.cacheWrite),
				showCount(a.uncachedIncludingWrites, a.known.denominator === null ? null : a.known.input! + a.known.cacheWrite!),
				a.outputCovered + "/" + a.attempts, showCount(a.output, a.known.output),
				g.metrics.passed && a.known.totalInput !== null ? (a.totalInput === null ? "未知 †" : "") + fmt(a.known.totalInput / g.metrics.passed) : null,
				a.costPerSuccess === null ? null : fmt(a.costPerSuccess, 6) + " " + a.cost?.unit);
		}),
		title("主请求", "明细/尝试", "命中率", "普通输入", "读", "写", "输入合计", "输出", "成本", "TTFT ms", "可见正文 ms"),
		...groupRows(paired, (label, g) => {
			const a = g.metrics.main;
			return row(label, a.covered + "/" + a.attempts, hit(a), showCount(a.input, a.known.input),
				showCount(a.cacheRead, a.known.cacheRead), showCount(a.cacheWrite, a.known.cacheWrite),
				showCount(a.totalInput, a.known.totalInput), showCount(a.output, a.known.output), priceText(a),
				showLatency(a.ttftMs), showLatency(a.firstTextMs));
		}),
		title("主请求变化", "命中率", "普通输入", "缓存读取", "合计输入", "TTFT ms", "成本"),
		...mainDeltas(paired),
		title("组", "全链路 TTFT 覆盖", "首段推理/正文/工具", "正文数", "正文 ms", "主 TTFT 覆盖", "主首段推理/正文/工具", "主正文数"),
		...groupRows(paired, (label, g) => {
			const cols = (a: ReturnType<typeof all>) => [a.ttftMs.count + "/" + a.attempts, [a.firstDeltaCounts.thinking,
				a.firstDeltaCounts.text, a.firstDeltaCounts.toolcall].join("/"), a.firstTextMs.count];
			return row(label, ...cols(all(g)), showLatency(all(g).firstTextMs), ...cols(g.metrics.main));
		}),

	];
	if (ARMS.some(a => cacheBounds(paired[a].metrics.main))) {
		lines.push("", "主请求总输入已知时，可把缺少明细的 token 分别按全未命中和全命中计算边界。区间不代表命中率估计值。",
			title("主请求", "未拆分输入", "命中率范围"),
			...groupRows(paired, (label, g) => {
				const b = cacheBounds(g.metrics.main);
				return b ? row(label, b.missing, percent(b.min) + "–" + percent(b.max)) : row(label, "不适用", hit(g.metrics.main));
			}));
	}
	lines.push(
		"",
		"## 分场景全链路",
		"",
		"业务失败留在有效样本内。超时、厂商错误、身份不符单列。每个场景每组计划 " + repeats + " 个有效任务。",
		title("场景", "组", "通过/有效", "明细/请求", "命中率", "普通输入", "读", "总输入", "TTFT ms", "耗时 s", "成本"));
	for (const id of CM_CASE_IDS) {
		lines.push(...groupRows(report.scenarios[id].paired, (label, g) => {
			const a = all(g);
			return row(cases[id], label, proportion(g.metrics.passed, g.metrics.valid), a.covered + "/" + a.attempts, hit(a),
				showCount(a.input, a.known.input), showCount(a.cacheRead, a.known.cacheRead),
				showCount(a.totalInput, a.known.totalInput), showLatency(a.ttftMs), showLatency(g.metrics.wallMs, 1000), priced(g));
		}));
	}
	lines.push(
		"", "## 压缩和恢复", "",
		"前台等待含阈值检查、等待已有候选或现场生成。后台生成墙钟不累加。动作只统计压缩后至下一次压缩前已验真的首次业务调用。推迟次数与独立卸载记录分别计数。旧版取消事件可能来自卸载。",
		title("组", "检查结果", "前台 ms/检查", "前台 ms/实际压缩", "前台 ms/任务", "摘要采用/候选", "等待候选 ms", "首次正确行动 ms", "行动/压缩", "卸载次数", "估算释放"),
		...groupRows(paired, (label, g) => {
			const r = g.recovery;
			return row(label, textCounts(r.outcomes), showLatency(r.waitMs), showLatency(r.cutMs), showLatency(r.waitPerTaskMs),
				proportion(r.adopted, r.candidates), showLatency(r.takeMs), showLatency(r.firstActionMs),
				r.firstActionMs.count + "/" + r.cuts, r.offloads, r.released === null ? null : Math.round(r.released));
		}),
		title("组", "后台有回执/尝试", "后台已知用量", "未采用", "各原因 × 候选数 (回执/请求，已知 tokens)", "后台生成 ms"),
		...groupRows(paired, (label, g) => {
			const r = g.recovery;
			const reasons = Object.entries(g.dispositions).map(([cause, data]) =>
				cause + " × " + data.count + " (" + data.reports + "/" + data.requests + "，" + (data.tokens ?? "未知") + ")").join("，");
			return row(label, r.backgroundCoverage + "/" + r.backgroundRequests, r.knownBackgroundTokens, r.discarded, reasons || "无", showLatency(r.generationMs));
		}),
		title("组", "整份/替换/首次即替换", "回查次数", "查询/按地址", "失败/回图", "回填码元", "超过 3 次的任务", "写入尝试/实际生效", "重复尝试/生效", "业务断言失败次数"),
		...groupRows(paired, (label, g) => {
			const r = g.recovery;
			return row(label, counts(r.packFull, r.packShort, r.packFirst), r.recalls, counts(r.query, r.ref),
				counts(r.errors, r.images), r.recallChars, r.recalls === null ? null : r.overThree, counts(r.writes, r.effects),
				counts(r.repeatAttempts, r.duplicateEffects), textCounts(r.invalidActions));
		}),
		title("组", "产物符合/已判", "操作约束失败任务", "读取/要求", "缺读/未完整/报错", "批次参数错误", "被拒工具调用分类"),
		...groupRows(paired, (label, g) => {
			const r = g.recovery;
			return row(label, r.scoredActions ? r.correctArtifacts + "/" + r.scoredActions : null,
				r.scoredActions ? r.actionViolations : null, counts(r.reads, r.requiredReads),
				counts(r.missedReads, r.incompleteReads, r.failedReads),
				r.wrongBatches, textCounts(g.denials));
		}),
		"",
		"混合压力下，同一任务两次主请求间有多次检查时，只按最后一次看前缀。位置从消息 0 起计。声明变化分母只含能检查工具和系统声明的请求。后五轮只计回执齐全的窗口，可重叠，不累加计费。",
		title("组", "结果", "检查后边界数", "可定位变化/最早位置", "声明变化/已查", "前一轮输入", "后一轮输入", "完整窗口数", "后五轮合计"),
		...ARMS.flatMap(arm => {
			const transitions = report.scenarios["mixed-pressure"].paired[arm].followup;
			const groups = Map.groupBy(transitions, c => checkLabels.get(c.check) ?? "未知");
			return Array.from(groups, ([kind, f]) => {
				const pos = timing(f.map(c => c.changed));
				const headers = f.filter(c => c.header !== null);
				const five = timing(f.filter(c => c.window.attempts === 5).map(c => c.window.totalInput));
				return row(labels[arm], kind, f.length, pos.count ? pos.count + "/" + pos.min : "无数据",
					headers.length ? counts(headers.filter(c => c.header).length, headers.length) : null,
					showLatency(timing(f.map(c => c.previous))), showLatency(timing(f.map(c => c.first))),
					five.count || "无数据", showLatency(five));
			});
		}),
		"", "## 全部尝试与异常", "",
		"含无效和重开的任务。产品启动与验收后清理不计入任务时间。请求自动重试关闭，含重试的等待与单次 TTFT 相同。整任务重开另计。已报告的后台输入输出只随模型尝试计一次。",
		title("组", "通过/尝试", "有效", "超时/厂商/无效", "重开", "请求/重试/错误/中止", "明细/总输入回执", "总输入", "可计价请求", "成本", "负载"),
		...groupRows(attempts, (label, g) => {
			const a = all(g), m = g.metrics, s = m.statuses;
			return row(label, proportion(m.passed, m.attempted), m.valid, [s.timeout, s["provider-error"], s.invalid].join("/"),
				g.restartedTasks, [a.attempts, a.retries, a.errors, a.aborted].join("/"), a.covered + "/" + a.totalCovered,
				showCount(a.totalInput, a.known.totalInput), a.priced, priced(g), showLatency(g.load));
		}),
		title("全部尝试", "通过/有效", "普通输入", "读", "写", "命中率", "输出", "TTFT ms", "验收后处理 ms"),
		...groupRows(attempts, (label, g) => {
			const a = all(g);
			return row(label, proportion(g.metrics.passed, g.metrics.valid), showCount(a.input, a.known.input),
				showCount(a.cacheRead, a.known.cacheRead), showCount(a.cacheWrite, a.known.cacheWrite), hit(a),
				showCount(a.output, a.known.output), showLatency(a.ttftMs), showLatency(g.cleanupMs));
		}),
		title("组", "慢任务", "重复号", "结果", "耗时 s", "主/全部请求", "压缩检查/累计 ms", "回查", "无效原因"),
		...groupRows(attempts, (label, g) => {
			const s = g.slowest;
			return row(label, s ? cases[s.scenario] : null, s?.repetition, s?.status, s ? fmt(s.ms! / 1000) : null,
				s && s.main + "/" + s.calls, s && s.checks + "/" + fmt(s.compactionMs), s?.recalls, textCounts(g.infra));
		}),
	);
	const exceptions = CM_CASE_IDS.flatMap(id => ARMS.flatMap(arm => {
		const g = report.scenarios[id].all[arm], m = g.metrics;
		return m.attempted === m.valid && !m.all.errors && !g.restartedTasks ? [] :
			[row(cases[id], labels[arm], m.attempted, m.valid, textCounts(g.infra), g.restartedTasks, m.all.errors, m.all.ttftMs.count)];
	}));
	if (exceptions.length) lines.push(title("异常场景", "组", "尝试", "有效", "未计分原因", "重开", "错误请求", "TTFT 覆盖数"), ...exceptions);
	if (route.provider === "qoder") lines.push(
		"", "Qoder 按会话去重。Cr 仅计 billable 有效回执，未确认的零价不能推断免费。下表覆盖全部任务尝试。",
		title("组", "有效回执", "其中非计费", "未知条目", "缺记录", "已知 Cr 小计"),
		...groupRows(attempts, (label, g) => row(label, g.credits.reported, g.credits.nonBillable, g.credits.unknown,
			g.credits.missing, g.credits.known === null ? null : fmt(g.credits.known, 6))),
	);
	return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const report = JSON.parse(readFileSync(process.argv[2], "utf8")) as Report;
	process.stdout.write(renderReport(report));
}
