import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { harvest } from "../src/loop/harvest-run.ts";
import { PACK_FULL_SENDS, PACK_PLACEHOLDER_BYTES, PACK_THRESHOLD_BYTES, RESULT_CAP_BYTES, TOOL_GROUPS, analyzeToolUse, toolGroup, toolUseMetrics } from "../src/loop/tool-use-harvest.ts";
import { defaultProductAgentDir } from "../src/product-runtime.ts";

let counter = 0;
type Line = Record<string, unknown>;
const header = (id = "s-t") => JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-01T10:00:00.000Z", cwd: "/work/app" });
/** One entry under an explicit parent, so a test can branch the tree. */
function under(parentId: string | null, item: Line & { entryType?: string }): Line & { id: string } {
	const id = `u${++counter}`;
	const { entryType, ...rest } = item;
	const timestamp = `2026-12-01T11:${String(counter % 60).padStart(2, "0")}:00.000Z`;
	return entryType ? { type: entryType, id, parentId, timestamp, ...rest } : { type: "message", id, parentId, timestamp, message: rest };
}
function chain(items: (Line & { entryType?: string })[], parentId: string | null = null): (Line & { id: string })[] {
	return items.map((item) => {
		const entry = under(parentId, item);
		parentId = entry.id;
		return entry;
	});
}
const user = (text: string) => ({ role: "user", content: text, timestamp: 0 });
const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", provider: "qoder", model: "dfmodel", timestamp: 0 });
const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse", provider: "qoder", model: "dfmodel", timestamp: 0 });
const result = (id: string, name: string, text = "ok", isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: 0 });
const compaction = () => ({ entryType: "compaction", summary: "summary", firstKeptEntryId: "x", tokensBefore: 120000 });
const lines = (entries: Line[], id?: string) => [header(id), ...entries.map((entry) => JSON.stringify(entry))];
/** Over the cap, under Observation Pack's threshold: nothing replaces it. */
const BIG = "x".repeat(RESULT_CAP_BYTES + 1000);
/** Over Observation Pack's threshold as well. */
const HUGE = "x".repeat(PACK_THRESHOLD_BYTES + 1000);

describe("tool-use harvest", () => {
	it("counts calls per tool and the result bytes above the cap", () => {
		const observation = analyzeToolUse(lines(chain([
			user("look around"),
			call("t1", "bash"),
			result("t1", "bash", BIG),
			call("t2", "bash"),
			result("t2", "bash", "é"),
			call("t3", "browser_inspect"),
			result("t3", "browser_inspect"),
			reply("done"),
		])));
		expect(observation?.requests).toBe(4);
		expect(observation?.tools.bash).toMatchObject({ calls: 2, results: 2, bytes: RESULT_CAP_BYTES + 1002, overCap: 1, excessBytes: 1000 });
		expect(observation?.tools.browser_inspect).toMatchObject({ calls: 1, results: 1, bytes: 2, overCap: 0, excessBytes: 0 });
	});

	it("weights a result by the requests that re-send it, and a compaction ends that", () => {
		const observation = analyzeToolUse(lines(chain([
			user("go"),
			call("t1", "bash"),
			result("t1", "bash", BIG),
			call("t2", "read"),
			result("t2", "read"),
			reply("half way"),
			compaction(),
			call("t3", "read"),
			result("t3", "read"),
			reply("done"),
		])));
		// The big result rides in the two requests before the compaction, not the two after it.
		expect(observation?.tools.bash).toMatchObject({ carriedBytes: (RESULT_CAP_BYTES + 1000) * 2, carriedExcessBytes: 2000 });
		expect(observation?.tools.read).toMatchObject({ results: 2, carriedBytes: 4, carriedExcessBytes: 0 });
	});

	it("applies Observation Pack: a large successful result is carried in full for two requests only", () => {
		const five = [reply("1"), reply("2"), reply("3"), reply("4"), reply("5")];
		const packed = analyzeToolUse(lines(chain([user("go"), call("t1", "bash"), result("t1", "bash", HUGE), ...five])))?.tools.bash;
		const excess = PACK_THRESHOLD_BYTES + 1000 - RESULT_CAP_BYTES;
		expect(packed).toMatchObject({ overCap: 1, overCapPacked: 1, overCapErrors: 0, carriedExcessBytes: excess * 5, carriedExcessBytesAfterPack: excess * PACK_FULL_SENDS });
		expect(packed?.carriedBytesAfterPack).toBe((PACK_THRESHOLD_BYTES + 1000) * 2 + PACK_PLACEHOLDER_BYTES * 3);

		// A failed result and one between the cap and the pack threshold both stay in place.
		const failed = analyzeToolUse(lines(chain([user("go"), call("t1", "bash"), result("t1", "bash", HUGE, true), ...five])))?.tools.bash;
		expect(failed).toMatchObject({ overCap: 1, overCapPacked: 0, overCapErrors: 1, carriedExcessBytesAfterPack: excess * 5, carriedBytesAfterPack: (PACK_THRESHOLD_BYTES + 1000) * 5 });
		const between = analyzeToolUse(lines(chain([user("go"), call("t1", "bash"), result("t1", "bash", BIG), ...five])))?.tools.bash;
		expect(between).toMatchObject({ overCap: 1, overCapPacked: 0, overCapErrors: 0, carriedExcessBytes: 5000, carriedExcessBytesAfterPack: 5000 });
	});

	it("mirrors Observation Pack's own threshold and full-send count", async () => {
		const source = await readFile(resolve(defaultProductAgentDir(), "../packages/rotom-sol-pi/src/sol-pi/extensions/observation-pack/observation.ts"), "utf8");
		expect(source).toContain(`export const THRESHOLD_BYTES = ${PACK_THRESHOLD_BYTES / 1024} * 1024;`);
		expect(source).toContain(`export const FULL_SENDS = ${PACK_FULL_SENDS};`);
		expect(source).toContain("!message.isError &&");
	});

	it("counts the requests on every branch below a result", () => {
		const trunk = chain([user("go"), call("t1", "bash"), result("t1", "bash", BIG)]);
		const fork = trunk.at(-1)!.id;
		const observation = analyzeToolUse(lines([...trunk, ...chain([reply("branch a")], fork), ...chain([reply("branch b"), reply("branch b again")], fork)]));
		expect(observation?.tools.bash?.carriedExcessBytes).toBe(3000);
	});

	it("does not count a forked file's copied prefix twice, but counts the requests the fork adds", () => {
		const seen = new Set<string>();
		const prefix = chain([user("go"), call("t1", "bash"), result("t1", "bash", BIG), reply("first answer")]);
		const first = analyzeToolUse(lines(prefix, "s-parent"), seen);
		const second = analyzeToolUse(lines([...prefix, ...chain([user("more"), reply("second answer")], prefix.at(-1)!.id)], "s-fork"), seen);
		expect(first?.tools.bash).toMatchObject({ calls: 1, results: 1, carriedExcessBytes: 1000 });
		expect(second?.requests).toBe(1);
		expect(second?.tools.bash).toMatchObject({ calls: 0, results: 0, bytes: 0, excessBytes: 0, carriedExcessBytes: 1000 });
		const metrics = toolUseMetrics([first!, second!]);
		expect(metrics.sessions).toBe(1);
		expect(metrics.totals).toMatchObject({ results: 1, excessBytes: 1000, carriedExcessBytes: 2000 });
	});

	it("reports each group once per session that called it, and an unknown tool under its own name", () => {
		const one = analyzeToolUse(lines(chain([user("a"), call("t1", "bash"), result("t1", "bash"), call("t2", "act_ui"), result("t2", "act_ui"), call("t3", "observe_ui"), result("t3", "observe_ui")]), "s-1"));
		const two = analyzeToolUse(lines(chain([user("b"), call("t4", "read"), result("t4", "read"), call("t5", "my_mcp_tool"), result("t5", "my_mcp_tool")]), "s-2"));
		const quiet = analyzeToolUse(lines(chain([user("c"), reply("no tools needed")]), "s-3"));
		const metrics = toolUseMetrics([one!, two!, quiet!]);
		expect(metrics.sessions).toBe(2);
		expect(metrics.groups).toEqual([
			{ group: "core", sessions: 2, calls: 2 },
			{ group: "Computer Use", sessions: 1, calls: 2 },
			{ group: "other: my_mcp_tool", sessions: 1, calls: 1 },
		]);
		expect(toolGroup("goal_complete")).toBe("Goal");
	});

	it("keeps the product's own footprint groups", async () => {
		const product = await import(pathToFileURL(resolve(defaultProductAgentDir(), "runtime/context-footprint.mjs")).href) as { TOOL_FOOTPRINT_GROUPS_V1: Record<string, string[]> };
		for (const [group, names] of Object.entries(product.TOOL_FOOTPRINT_GROUPS_V1)) expect([...(TOOL_GROUPS[group] ?? [])].sort(), group).toEqual([...names].sort());
	});
});

describe("harvest output", () => {
	let root: string | undefined;
	afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = undefined; });

	it("writes tool-use.jsonl and a report section with names and counts only", async () => {
		root = await mkdtemp(join(tmpdir(), "rotom-tool-use-harvest-"));
		const sessions = join(root, "sessions", "--work-app--");
		await mkdir(sessions, { recursive: true });
		const entries = chain([user("secret request text"), call("t1", "bash", { command: "cat secret-file" }), result("t1", "bash", `secret output ${BIG}`), reply("done")]);
		await writeFile(join(sessions, "one.jsonl"), lines(entries, "s-out").join("\n"));
		const output = await harvest({ sessionsDir: join(root, "sessions"), outRoot: join(root, "out"), since: new Date(0), now: new Date("2026-12-07T00:00:00Z"), excerpts: false });
		expect(output.toolUse).toHaveLength(1);
		const jsonl = await readFile(join(output.outDir, "tool-use.jsonl"), "utf8");
		for (const secret of ["secret request text", "secret-file", "secret output"]) expect(jsonl).not.toContain(secret);
		expect(JSON.parse(jsonl.trim())).toMatchObject({ sessionId: "s-out", requests: 2, tools: { bash: { calls: 1, overCap: 1, excessBytes: 1014 } } });
		const report = await readFile(join(output.outDir, "report.md"), "utf8");
		expect(report).toContain("## Tool use and result sizes");
		expect(report).toContain("| core | 1 | 100% | 1 |");
		expect(report).toContain("| bash | 1 | 9206 | 1 | 0 | 0 | 100% | 100% |");
		const summary = JSON.parse(await readFile(join(output.outDir, "summary.json"), "utf8"));
		expect(summary.toolUse).toMatchObject({ capBytes: 8192, sessions: 1, totals: { excessBytes: 1014 } });
	});
});
