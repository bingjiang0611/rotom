import { describe, expect, it } from "vitest";
import { analyzeSession, createHarvestShared } from "../src/loop/harvest.ts";
import { analyzeCompactions, compactionMetrics } from "../src/loop/compaction-harvest.ts";
import { dimensionRatesWithoutLargestSession, modelRatesWithoutLargestSession } from "../src/loop/harvest-models.ts";
import { applyRoutineRepeats, markRoutineRepeats } from "../src/loop/harvest-repeat.ts";
import { repeatKey } from "../src/loop/harvest-text.ts";
import { type Line, chain, reply, session, user } from "./loop-harvest-fixtures.ts";

describe("routine repeat detection", () => {
	// A periodic instruction that the agent answered correctly each time is noise, not a person
	// having to step in. The rule needs the whole window's counts, so it runs after the walk.
	const instruction = "本次仅是维护验证，请实际用只读工具读取两个配置，只回答采集通道与 workspaceId";

	function walk(lines: Line[]) {
		const shared = createHarvestShared();
		const analyzed = analyzeSession(session(lines), { sessionFile: "/s.jsonl", excerpts: true, shared });
		if (!analyzed) throw new Error("not a session");
		applyRoutineRepeats([analyzed.session], markRoutineRepeats(shared), analyzed.incidents);
		return analyzed;
	}

	it("drops a periodic re-send that was answered correctly every time", () => {
		const { incidents, session: summary } = walk(chain([
			user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"),
			user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"),
			user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats).toHaveLength(2);
		expect(repeats.every((incident) => incident.detail.routine === true)).toBe(true);
		// Both totals drop the excluded repeats: the incidents stay in the queue for triage.
		expect(summary.interventions).toBe(0);
		expect(summary.northStarV2).toBe(0);
		// The model maps and their sensitivity views are derived from the same exclusion.
		expect(summary.interventionModels).toEqual({});
		expect(summary.v2Models).toEqual({});
		expect([...dimensionRatesWithoutLargestSession([summary], () => "all").values()][0]).toMatchObject({ v2: 0 });
		expect([...modelRatesWithoutLargestSession([summary]).values()][0]).toMatchObject({ v2: 0 });
	});

	it("keeps a dual-signal user turn counted when the repeat on that entry is routine", () => {
		const correction = "不对，我说的是我们之前约定的路由配置不要动";
		const { incidents, session: summary } = walk(chain([
			user(correction), reply("好的"),
			user(correction), reply("好的"),
			user(correction), reply("好的"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats).toHaveLength(2);
		expect(repeats.every((incident) => incident.detail.routine === true)).toBe(true);
		expect(incidents.filter((incident) => incident.kind === "user_correction")).toHaveLength(2);
		// Both entries still carry user_correction, so the routine repeat must not erase them.
		expect(summary.interventions).toBe(2);
		expect(summary.northStarV2).toBe(2);
		expect(summary.interventionModels).toEqual({ "qoder/dfmodel": 2 });
	});

	it("keeps a non-routine session's model counts and drops routine repeats from post-compaction intervention rates", () => {
		const lines = session(chain([
			user("开始"), reply("好的"),
			{ entryType: "compaction", summary: "summary", firstKeptEntryId: "x", tokensBefore: 120000, details: { readFiles: [], modifiedFiles: [] } },
			user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"),
			user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"),
			user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"),
		]));
		const shared = createHarvestShared();
		const analyzed = analyzeSession(lines, { sessionFile: "/s.jsonl", excerpts: false, shared });
		if (!analyzed) throw new Error("not a session");
		applyRoutineRepeats([analyzed.session], markRoutineRepeats(shared), analyzed.incidents);
		expect(analyzed.session.interventions).toBe(0);
		expect(analyzed.session.interventionModels).toEqual({});
		const observations = analyzeCompactions(lines, analyzed.incidents);
		expect(observations).toHaveLength(1);
		expect(observations[0]!.interventionsAfter).toBe(0);
		expect(compactionMetrics(observations).interventionsAfter).toBe(0);
	});

	it("keeps a repeat that followed an answer with no content", () => {
		const { incidents, session: summary } = walk(chain([
			user(instruction), reply(""),
			user(instruction), reply(""),
			user(instruction), reply("采集通道 trace/scry，workspaceId rate-native"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats.length).toBeGreaterThan(0);
		expect(repeats.some((incident) => incident.detail.routine !== true)).toBe(true);
		expect(summary.northStarV2).toBeGreaterThan(0);
	});

	it("keeps a one-off repeat: periodicity needs three occurrences", () => {
		const { incidents } = walk(chain([
			user(instruction), reply("采集通道 trace/scry，workspaceId rate-native"),
			user(instruction), reply("采集通道 trace/scry，workspaceId rate-native"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats).toHaveLength(1);
		expect(repeats[0].detail.routine).toBeUndefined();
	});

	// A watcher that dispatches work by sending one fixed template with only a new commit id in it
	// would otherwise read as a person asking again. Fixture text, ids and paths are invented.
	const dispatch = (id: string) => `收件箱 inbox/ticket-queue.md 有新派单（提交 ${id}）。收件箱在 demo-board 仓库里：执行 git -C /work/demo-board fetch origin topic/queue，再用 git -C /work/demo-board show origin/topic/queue:inbox/ticket-queue.md 阅读这次新增的段落并执行。规矩写在文件开头：只改 inbox 里列出的文件，不要动公共脚本，跑完自带检查，然后按格式回报。报告要写清做完的项、没做的项、每条的证据路径，以及有没有需要我拍板的地方。`;

	it("drops a dispatch template that differs only by its commit id", () => {
		const { incidents, session: summary } = walk(chain([
			user(dispatch("1a2b3c4d5e6f")), reply("已处理 1a2b3c4d5e6f，结论见回执"),
			user(dispatch("7a8b9c0d1e2f")), reply("已处理 7a8b9c0d1e2f，结论见回执"),
			user(dispatch("3c4d5e6f7a8b")), reply("已处理 3c4d5e6f7a8b，结论见回执"),
			user(dispatch("9e0f1a2b3c4d")), reply("已处理 9e0f1a2b3c4d，结论见回执"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats).toHaveLength(3);
		expect(repeats.every((incident) => incident.detail.routine === true)).toBe(true);
		expect(summary.northStarV2).toBe(0);
	});

	it("still counts a dispatch template that appears only twice", () => {
		const { incidents } = walk(chain([
			user(dispatch("1a2b3c4d5e6f")), reply("已处理，结论见回执"),
			user(dispatch("7a8b9c0d1e2f")), reply("已处理，结论见回执"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats).toHaveLength(1);
		expect(repeats[0].detail.routine).toBeUndefined();
	});

	it("never marks a resend after a failed answer as routine", () => {
		// The older rule drops resends after a failed answer before this one runs, so the assertion
		// is that nothing from that shape becomes routine and nothing is subtracted from the totals.
		for (const stopReason of ["error", "aborted"]) {
			const { incidents } = walk(chain([
				user(dispatch("1a2b3c4d5e6f")), reply("未完成", stopReason),
				user(dispatch("7a8b9c0d1e2f")), reply("未完成", stopReason),
				user(dispatch("3c4d5e6f7a8b")), reply("已处理，结论见回执"),
			]));
			const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
			expect(repeats.filter((incident) => incident.detail.routine === true), stopReason).toHaveLength(0);
		}
	});

	it("still counts a repeat whose previous answer had not finished", () => {
		const { incidents, session: summary } = walk(chain([
			user(dispatch("1a2b3c4d5e6f")), reply("", "toolUse"),
			user(dispatch("7a8b9c0d1e2f")), reply("", "toolUse"),
			user(dispatch("3c4d5e6f7a8b")), reply("已处理，结论见回执"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats.length).toBeGreaterThan(0);
		expect(repeats.some((incident) => incident.detail.routine !== true)).toBe(true);
		expect(summary.northStarV2).toBeGreaterThan(0);
	});

	it("still counts two near-identical re-asks that carry no id", () => {
		const ask = "把导出功能里的时间戳统一成 ISO 格式，其它字段不要动，改完跑一遍现有测试";
		const { incidents } = walk(chain([
			user(ask), reply("改好了"),
			user(`${ask}，另外把导出的文件名也带上日期`), reply("改好了"),
			user(`${ask}，另外把导出的文件名也带上日期`), reply("改好了"),
		]));
		const repeats = incidents.filter((incident) => incident.kind === "user_repeat");
		expect(repeats.length).toBeGreaterThan(0);
		expect(repeats.every((incident) => incident.detail.routine !== true)).toBe(true);
	});

	it("does not treat an ordinary word made of a-f letters as a variable fragment", () => {
		// Three otherwise identical messages differing by one such word stay three different keys.
		for (const word of ["defaced", "effaced", "acceded"]) {
			const text = `请解释 ${word} 这个词在日志里的含义，只回答含义，不改任何文件`;
			const { incidents } = walk(chain([
				user(text), reply("已解释"),
				user(text), reply("已解释"),
				user(text), reply("已解释"),
			]));
			// The same sentence is genuinely periodic, so it is routine; the point is only that
			// different such words never collapse into one key.
			expect(incidents.filter((incident) => incident.kind === "user_repeat")).toHaveLength(2);
		}
		expect(repeatKey("请解释 defaced 这个词在日志里的含义")).not.toBe(repeatKey("请解释 effaced 这个词在日志里的含义"));
		expect(repeatKey("提交 4720984b7eda 完成")).toBe(repeatKey("提交 9f0e1d2c3b4a 完成"));
		expect(repeatKey("任务 123456 完成")).toBe(repeatKey("任务 654321 完成"));
		expect(repeatKey("任务 12345 完成")).not.toBe(repeatKey("任务 65432 完成"));
	});
});