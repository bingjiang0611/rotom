import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFrictionSummary, renderFrictionSection, summarizeFrictionLines } from "../src/loop/harvest.ts";
import { harvest } from "../src/loop/harvest-run.ts";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function sessionLines(): string[] {
	return [
		JSON.stringify({ type: "session", version: 3, id: "s-friction", timestamp: "2026-12-10T10:00:00.000Z", cwd: "/work/app" }),
		JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-12-10T10:01:00.000Z", message: { role: "user", content: "check build", timestamp: 0 } }),
		JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-10T10:02:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "all green" }], stopReason: "stop", provider: "qoder", model: "dfmodel", timestamp: 0 } }),
	];
}

describe("friction harvest", () => {
	it("deduplicates by fingerprint, filters by window, and skips malformed lines", () => {
		const lines = [
			JSON.stringify({
				schema: "rotom-friction/v1",
				timestamp: "2026-12-01T08:00:00.000Z",
				fingerprint: "aaaaaaaaaaaaaaaa",
				category: "tool_bug",
				component: "browser_inspect",
				summary: "old report outside window",
				sessionId: "s-old",
			}),
			JSON.stringify({
				schema: "rotom-friction/v1",
				timestamp: "2026-12-10T08:00:00.000Z",
				fingerprint: "1111111111111111",
				category: "stale_doc",
				component: "search_tools",
				summary: "missing Browser Devtools group in description",
				sessionId: "s-1",
				model: { provider: "qoder", id: "dfmodel" },
			}),
			JSON.stringify({
				schema: "rotom-friction/v1",
				timestamp: "2026-12-11T09:00:00.000Z",
				fingerprint: "1111111111111111",
				category: "stale_doc",
				component: "search_tools",
				summary: "missing Browser Devtools group in description",
				sessionId: "s-2",
				model: { provider: "qoder", id: "dfmodel" },
			}),
			JSON.stringify({
				timestamp: "2026-12-12T10:00:00.000Z",
				category: "auth_env",
				component: "qoder",
				summary: "missing OAuth token in headless cron",
				sessionId: "s-3",
			}),
			"{torn json line",
			"",
		];

		const summary = summarizeFrictionLines(lines, { since: new Date("2026-12-05T00:00:00.000Z") });
		expect(summary.total).toBe(3);
		expect(summary.unique).toBe(2);
		expect(summary.outsideWindow).toBe(1);
		expect(summary.skippedLines).toBe(1);
		expect(summary.byCategory).toEqual({ stale_doc: 2, auth_env: 1 });
		expect(summary.lastSeen).toBe("2026-12-12T10:00:00.000Z");
		expect(summary.clusters[0]).toMatchObject({
			fingerprint: "1111111111111111",
			category: "stale_doc",
			component: "search_tools",
			count: 2,
			sessions: 2,
			firstSeen: "2026-12-10T08:00:00.000Z",
			lastSeen: "2026-12-11T09:00:00.000Z",
			models: ["qoder/dfmodel"],
		});
		expect(summary.clusters[1]).toMatchObject({
			category: "auth_env",
			component: "qoder",
			count: 1,
			sessions: 1,
		});
		expect(summary.clusters[1]!.fingerprint).toMatch(/^[0-9a-f]{16}$/u);

		const md = renderFrictionSection(summary).join("\n");
		expect(md).toContain("## Friction reports (unattended)");
		expect(md).toContain("3 report(s) deduplicated to 2 unique fingerprint(s)");
		expect(md).toContain("`search_tools`");
	});

	it("refuses symlinked friction.jsonl", async () => {
		const root = await mkdtemp(join(tmpdir(), "loop-friction-symlink-"));
		roots.push(root);
		const target = join(root, "real.jsonl");
		await writeFile(
			target,
			`${JSON.stringify({ timestamp: "2026-12-10T08:00:00.000Z", fingerprint: "1111111111111111", category: "other", component: "x", summary: "y", sessionId: "s" })}\n`,
		);
		const link = join(root, "friction.jsonl");
		await symlink(target, link);

		const result = await readFrictionSummary(link);
		expect(result.present).toBe(false);
		expect(result.summary.total).toBe(0);
	});

	it("wires deduplicated friction reports into harvest summary.json and report.md without adding extra files or changing north-star counts", async () => {
		const root = await mkdtemp(join(tmpdir(), "loop-harvest-friction-"));
		roots.push(root);
		const sessionsDir = join(root, "sessions", "--work-app--");
		const loopDir = join(root, "loop");
		await mkdir(sessionsDir, { recursive: true });
		await mkdir(loopDir, { recursive: true, mode: 0o700 });
		await writeFile(join(sessionsDir, "2026-12-10_s-friction.jsonl"), `${sessionLines().join("\n")}\n`);
		await writeFile(
			join(loopDir, "friction.jsonl"),
			[
				JSON.stringify({
					schema: "rotom-friction/v1",
					timestamp: "2026-12-10T11:00:00.000Z",
					fingerprint: "abcdef0123456789",
					category: "silent_truncation",
					component: "bash",
					summary: "stderr clipped without hint",
					sessionId: "s-friction",
				}),
				JSON.stringify({
					schema: "rotom-friction/v1",
					timestamp: "2026-12-11T11:00:00.000Z",
					fingerprint: "abcdef0123456789",
					category: "silent_truncation",
					component: "bash",
					summary: "stderr clipped without hint",
					sessionId: "s-other",
				}),
			].join("\n") + "\n",
			{ mode: 0o600 },
		);

		const result = await harvest({
			sessionsDir: join(root, "sessions"),
			outRoot: loopDir,
			since: new Date("2026-12-01T00:00:00.000Z"),
			now: new Date("2026-12-14T00:00:00.000Z"),
			excerpts: false,
		});

		expect(result.sessions).toHaveLength(1);
		expect(result.sessions[0]!.northStarV2).toBe(0);
		expect(result.incidents).toHaveLength(0);
		expect(result.friction).toMatchObject({ total: 2, unique: 1, byCategory: { silent_truncation: 2 } });
		expect((await readdir(result.outDir)).sort()).toEqual([
			"compactions.jsonl",
			"incidents.jsonl",
			"report.md",
			"sessions.jsonl",
			"summary.json",
			"tool-use.jsonl",
		]);
		const summary = JSON.parse(await readFile(join(result.outDir, "summary.json"), "utf8"));
		expect(summary.friction).toMatchObject({ total: 2, unique: 1 });
		const report = await readFile(join(result.outDir, "report.md"), "utf8");
		expect(report).toContain("## Friction reports (unattended)");
		expect(report).toContain("| 2 | 2 | silent_truncation | `bash` | stderr clipped without hint |");
	});
});
