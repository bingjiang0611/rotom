import { describe, expect, it } from "vitest";
import { analyzeSession, createHarvestShared } from "../src/loop/harvest.ts";
import { applyRoutineRepeats, markRoutineRepeats } from "../src/loop/harvest-repeat.ts";
import { renderReport } from "../src/loop/harvest-report.ts";
import { type Line, call, chain, reply, result, session, user } from "./loop-harvest-fixtures.ts";

// The queue exists to spend a fixed weekly budget on the sessions most likely to teach something.
// A script re-sending one template is not that: the north star already drops those repeats, so
// they must not rank a session to the front either.

/** The fixture header hard-codes one session id; the queue prints ids, so each session needs its own. */
function sessionWith(id: string, lines: Line[]): string[] {
	const [header, ...rest] = session(lines);
	return [JSON.stringify({ ...JSON.parse(header), id }), ...rest];
}

const instruction = "本次仅是维护验证，请实际用只读工具读取两个配置，只回答采集通道与 workspaceId";

/** Repeated identical instructions answered correctly each time: every repeat is routine. */
function dispatchTurns(): (Record<string, unknown> & { entryType?: string })[] {
	const turns = [];
	for (let index = 0; index < 4; index++) {
		turns.push(user(instruction), reply("- 采集通道：trace、scry - workspaceId：rate-native"));
	}
	return turns;
}

function analyzeAll(sessions: { id: string; lines: Line[] }[]) {
	const shared = createHarvestShared();
	const analyzed = sessions.map(({ id, lines }) => {
		const one = analyzeSession(sessionWith(id, lines), { sessionFile: `/${id}.jsonl`, excerpts: false, shared });
		if (!one) throw new Error("not a session");
		return one;
	});
	applyRoutineRepeats(
		analyzed.map((one) => one.session),
		markRoutineRepeats(shared),
		analyzed.flatMap((one) => one.incidents),
	);
	return analyzed;
}

/** Row order in the rendered triage queue, as ids (the table prints the first eight characters). */
function queueOrder(analyzed: ReturnType<typeof analyzeAll>): string[] {
	const report = renderReport({
		generatedAt: "2026-12-13T00:00:00.000Z",
		metricVersion: "v2.3",
		since: "2026-11-15T00:00:00.000Z",
		sessionsDir: "/work/sessions",
		sessions: analyzed.map((one) => one.session),
		incidents: analyzed.flatMap((one) => one.incidents),
		skipped: {},
	});
	const section = report.slice(report.indexOf("## Triage queue"));
	return section
		.split("\n")
		.filter((line) => line.startsWith("| ") && !line.startsWith("| Score") && !line.startsWith("| ---"))
		.map((line) => line.split("|")[2].trim())
		.filter((id) => id.length > 0);
}

describe("triage queue ranking", () => {
	it("ranks a session with real corrections above one that only re-sends a template", () => {
		const analyzed = analyzeAll([
			{
				id: "0000aaaa",
				lines: chain([
					...dispatchTurns(),
					// One genuine failure keeps this session in the queue without a routine repeat.
					call("c1", "bash", { command: "npm test" }),
					result("c1", "bash", true, "boom"),
					call("c2", "bash", { command: "npm test" }),
					result("c2", "bash", true, "boom"),
				] as Line[]),
			},
			{
				id: "0000bbbb",
				lines: chain([
					user("请把这个函数改成异步的"),
					reply("改好了"),
					user("不对，你改错文件了"),
					reply("换到正确的文件"),
					user("我说的是另一个模块"),
					reply("已改到那个模块"),
				]),
			},
		]);

		const dispatch = analyzed[0];
		const corrections = analyzed[1];
		// The repeats are still detected and still counted in incidentCounts; only the rank ignores them.
		expect(dispatch.session.incidentCounts.user_repeat).toBeGreaterThan(0);
		expect(corrections.session.incidentCounts.user_correction).toBe(2);

		expect(queueOrder(analyzed)).toEqual(["0000bbbb", "0000aaaa"]);
	});

	it("leaves a session whose only signal is routine re-dispatch out of the queue", () => {
		const analyzed = analyzeAll([{ id: "0000cccc", lines: chain(dispatchTurns() as Line[]) }]);

		expect(analyzed[0].session.incidentCounts.user_repeat).toBeGreaterThan(0);
		expect(analyzed[0].session.northStarV2).toBe(0);
		expect(queueOrder(analyzed)).toEqual([]);
	});
});