/**
 * The correction detector against the rewritten examples in
 * docs/agent/correction-detector-labels-2026-11-30.md: each keeps the sentence shape of a labeled
 * hit with every detail replaced. False hits must stay out, true corrections must stay in, and the
 * two true corrections the revision gives up are pinned so the trade is visible.
 */
import { describe, expect, it } from "vitest";
import { checkLabels, parseCorrectionLabels } from "../src/loop/label-check.ts";
import { correctionPattern, correctionPatterns, isCorrection } from "../src/loop/harvest-text.ts";

const falseHits = [
	"不是总共 500 MB 吗，怎么这里只显示可用 80 MB？",
	"不是正在导出一份新的报表吗，现在跑出结果了吗？",
	"不是可以直接用命令行完成、不用打开图形界面吗？",
	"收尾前做一次复盘：把这周返工过的任务整理出来，写清第一遍为什么不对，下次怎么避开。",
	"先贴出校验脚本清单给我看：清单里缺文件时必须直接报错；如果现在不是这样，先改成这样并补一条测试。",
	"你没动过本机的 DNS 设置吧？",
	"你没改本机的网络配置吧？",
	"更正一下，刚才我记混了任务来源；忽略那句，你没有采用缓存方案的理由我认可，按原计划继续。",
	"为什么不直接用分页游标来做增量同步呢？",
	"还是没懂，这两个指标之间到底是什么关系，给我画个流程图吧。",
	"这个导出任务不能定时执行吗？还是没有这种能力？",
	"旧的临时分支已经停用，不要再推送了。请切到新的发布分支，重新跑一遍构建和检查。",
	"这一步没问题，后面都在网页端走审批合并，不要再用命令行跳过评审流程了。",
	"改成导出报告时自动刷新图表吧，不要再让用户手动点重新计算。",
];

const trueCorrections = [
	"不是之前说过首页不要展示这个统计卡片吗？",
	"官方示例都是用回调函数处理的，为什么你没有这么写？你这套写法哪来的？",
	"图里这一块漏掉了吧，状态流转里不是还有定时校验那一步吗？",
	"我的意思是我本机现在的时区和语言配置值是什么，我要去另一台机器配成一样的。",
	"恢复到上一版吧，我说的是柱状图标签不要折叠，数值为空时显示横杠就行。",
	"按你刚才改完的版本重开终端试了，还是不行，还是报同样的连接超时。",
	"重启以后还是没生效，配置文件里的端口没变。",
	// Recovered after the 2026-11-30 recheck on the labeled set.
	"官方文档都是用流式解析来处理的，为什么你没有？你这套写法是从哪来的？",
	"配置文件写到哪去了，你为什么没用现成工具里的那份配置？",
	"不是说首页不要展示这个统计数字吗？",
	"不是说按参考项目的架构方案来做吗，怎么还保留了旧链路？",
];

describe("correction detector, revised 2026-11-30", () => {
	it.each(falseHits)("does not flag a question or a forward-looking instruction: %s", (text) => {
		expect(isCorrection(text)).toBe(false);
	});

	it.each(trueCorrections)("flags a correction: %s", (text) => {
		expect(isCorrection(text)).toBe(true);
	});

	it("names the pattern that matched by slot, first and all, never the text", () => {
		expect(correctionPattern("不对，应该改 parser")).toBe(0);
		expect(correctionPattern("我说的是另一个文件")).toBe(3);
		expect(correctionPattern("帮我加一个测试")).toBe(-1);
		expect(correctionPatterns("不对，你没有跑测试")).toEqual([0, 2]);
		expect(correctionPatterns("帮我加一个测试")).toEqual([]);
	});

	it("gives up two labeled shapes that are worded like questions", () => {
		// Both were true corrections in the labels, but their wording matches the questions that made
		// up most false hits. Precision was chosen over them; label-check measures the cost.
		expect(isCorrection("不是同一个账号，这张截图是我用测试账号登进去看到的。")).toBe(false);
		expect(isCorrection("模板目录本来就引用了这个素材包，为什么不直接把新字体放进这个素材包？")).toBe(false);
		// Still flagged and still false: an option answer that says 漏掉了, and 还是不行 about an
		// outside system. Telling them apart needs the turn before, not a keyword.
		expect(isCorrection("问题 1 选「其他」：直接重做成本太高，但只写说明又漏掉了一个更简单的做法，改按现有接口实现。")).toBe(true);
		expect(isCorrection("还是不行，把那台测试服务器重启一下试试呢？")).toBe(true);
	});
});

describe("label-check", () => {
	const labels = parseCorrectionLabels([
		JSON.stringify({ incident: "s1:e1", label: "TP" }),
		JSON.stringify({ incident: "s1:e2", label: "FP", subtype: "提问" }),
		JSON.stringify({ incident: "s2:e3", label: "TP" }),
		JSON.stringify({ incident: "s9:e9", label: "FP" }),
		JSON.stringify({ incident: { sessionId: "s2", entryId: "e4" }, label: "FP" }),
	].join("\n"));

	it("counts kept and lost corrections, kept and removed false hits, and unlabeled hits", () => {
		const result = checkLabels(labels, [{ sessionId: "s1", entryId: "e1" }, { sessionId: "s2", entryId: "e4" }, { sessionId: "s2", entryId: "e5" }], new Set(["s1", "s2"]));
		expect(result).toMatchObject({ covered: 4, notCovered: 1, tpKept: 1, tpLost: 1, fpKept: 1, fpRemoved: 1, labeledPrecision: 0.5, labeledRecall: 0.5, unlabeledHits: ["s2:e5"], lostTp: ["s2:e3"], keptFp: ["s2:e4"] });
	});

	it("refuses a label without an id or with an unknown label", () => {
		expect(() => parseCorrectionLabels(JSON.stringify({ label: "TP" }))).toThrow(/incident id/u);
		expect(() => parseCorrectionLabels(JSON.stringify({ incident: "a:b", label: "maybe" }))).toThrow(/TP or FP/u);
	});
});
