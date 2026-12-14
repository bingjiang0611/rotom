import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { LEDGER_SCHEMA } from "../src/loop/ledger.ts";
import {
	UNHOBBLE_SCHEMA,
	auditDeferredToolsDrift,
	renderUnhobbleMarkdown,
	runUnhobbleAudit,
	scanPromptAntiPatterns,
	scanSmallTokenCaps,
} from "../src/loop/unhobble.ts";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function writeFixtureFile(root: string, relPath: string, content: string): Promise<void> {
	const full = join(root, relPath);
	await mkdir(join(full, ".."), { recursive: true });
	await writeFile(full, content, "utf8");
}

async function createFixtureRepo(): Promise<{ root: string; frictionPath: string }> {
	const root = await mkdtemp(join(tmpdir(), "loop-unhobble-"));
	roots.push(root);

	await writeFixtureFile(root, "docs/source.md", "# fixture source\n");
	await writeFixtureFile(
		root,
		"rotom/evals/loop/ledger/2026-10.json",
		JSON.stringify([
			{
				schema: LEDGER_SCHEMA,
				id: "L-2026-10-10-old-prompt",
				date: "2026-10-10",
				title: "Old unmeasured prompt",
				hypothesis: "Might help",
				change: "prompt",
				measurement: "none",
				result: "inconclusive",
				evidence: "inconclusive",
				decision: "shipped",
				source: "docs/source.md",
			},
			{
				schema: LEDGER_SCHEMA,
				id: "L-2026-10-12-shipped-mech",
				date: "2026-10-12",
				title: "Shipped unmeasured mechanism",
				hypothesis: "Reduces retries",
				change: "mechanism",
				measurement: "manual",
				result: "unmeasured",
				evidence: "unmeasured",
				decision: "shipped",
				source: "docs/source.md",
			},
			{
				schema: LEDGER_SCHEMA,
				id: "L-2026-10-15-measured-good",
				date: "2026-10-15",
				title: "Measured improvement",
				hypothesis: "Improves gate",
				change: "mechanism",
				measurement: "10 pairs",
				result: "improved",
				evidence: "improved",
				decision: "shipped",
				source: "docs/source.md",
			},
			{
				schema: LEDGER_SCHEMA,
				id: "L-2026-10-18-reverted",
				date: "2026-10-18",
				title: "Reverted unmeasured",
				hypothesis: "Test",
				change: "mechanism",
				measurement: "none",
				result: "reverted",
				evidence: "unmeasured",
				decision: "reverted",
				source: "docs/source.md",
			},
		]),
	);

	// Category b: small caps in production files (and safe/ignored values)
	await writeFixtureFile(
		root,
		"packages/sample/src/config.ts",
		[
			"// maxTokens: 1024 in a comment should be ignored",
			"export const GOOD = { maxTokens: 16384, outputTokens: 0, contextWindow: 128_000 };",
			"export const BAD_OUT = { outputTokens: 2048 };",
			"export const BAD_MAX = { maxTokens: 4_096 };",
		].join("\n"),
	);
	await writeFixtureFile(
		root,
		"rotom/extensions/qoder/catalog.mjs",
		"export const fallback = { contextWindow: 32000 };\n",
	);
	await writeFixtureFile(
		root,
		"packages/sample/src/config.test.ts",
		"export const TEST_CAP = { maxTokens: 128, outputTokens: 128, contextWindow: 4096 };\n",
	);

	// Category c: prompt anti-patterns
	await writeFixtureFile(
		root,
		"rotom/extensions/noisy-policy/index.ts",
		[
			"export const PROMPT = `",
			"- You MUST ALWAYS verify before acting.",
			"- CRITICAL: NEVER skip checks.",
			"- Every 25 tool calls write a progress note.",
			"- Do not guess paths.",
			"- Do not retry failed edits.",
			"- Never run destructive commands.",
			"- Never skip verification.",
			"- Do not claim completion without proof.",
			"`;",
		].join("\n"),
	);
	await writeFixtureFile(
		root,
		"rotom/skills/demo/SKILL.md",
		"# Demo Skill\n\nIMPORTANT: follow this workflow every 10 tool calls.\n",
	);

	// Category d: deferred-tools drift
	await writeFixtureFile(
		root,
		"rotom/extensions/third-party/deferred-tools/register.ts",
		[
			'export const DEFERRED_TOOL_SEARCH_NAME = "search_tools";',
			'export const DEFERRED_TOOL_ROUTING_GUIDELINES = ["Specialized Subagent tools are available on demand."];',
			"export const DEFERRED_CAPABILITY_GROUPS = [",
			'  { id: "subagent", label: "Subagent", toolNames: ["subagent", "subagent_wait"] },',
			'  { id: "browser", label: "Browser Devtools", toolNames: ["browser_devtools"] },',
			'  { id: "computer_use_admin", label: "Computer Use administration", toolNames: ["manage_app"] },',
			"] as const;",
			"export function register(pi: any) {",
			"  pi.registerTool({",
			"    name: DEFERRED_TOOL_SEARCH_NAME,",
			'    description: "Search for Subagent tools. Browser and Computer Use tools are already active.",',
			'    promptSnippet: "Search for Subagent tools",',
			"    promptGuidelines: [...DEFERRED_TOOL_ROUTING_GUIDELINES],",
			"    async execute() { return { content: [{ type: 'text', text: 'Browser Devtools, Computer Use administration' }] }; },",
			"  });",
			"}",
		].join("\n"),
	);

	// Category e: stale + low-usage friction.jsonl
	const frictionPath = join(root, "loop", "friction.jsonl");
	await mkdir(join(root, "loop"), { recursive: true, mode: 0o700 });
	await writeFile(
		frictionPath,
		[
			JSON.stringify({
				schema: "rotom-friction/v1",
				timestamp: "2026-11-01T10:00:00.000Z",
				fingerprint: "1234567890abcdef",
				category: "tool_bug",
				component: "edit",
				summary: "ambiguous line match message",
				sessionId: "s1",
			}),
			JSON.stringify({
				schema: "rotom-friction/v1",
				timestamp: "2026-11-02T10:00:00.000Z",
				fingerprint: "1234567890abcdef",
				category: "tool_bug",
				component: "edit",
				summary: "ambiguous line match message",
				sessionId: "s2",
			}),
		].join("\n") + "\n",
		{ mode: 0o600 },
	);

	return { root, frictionPath };
}

describe("loop unhobble audit", () => {
	it("detects all five actionable categories and renders markdown and JSON", async () => {
		const { root, frictionPath } = await createFixtureRepo();
		const report = await runUnhobbleAudit({
			repoRoot: root,
			frictionPath,
			now: new Date("2026-12-14T00:00:00.000Z"),
		});

		expect(report.schema).toBe(UNHOBBLE_SCHEMA);

		// 1. Shipped entries with unmeasured / inconclusive evidence (prompt before mechanism)
		expect(report.unmeasuredShipped.map((e) => e.id)).toEqual([
			"L-2026-10-10-old-prompt",
			"L-2026-10-12-shipped-mech",
		]);
		expect(report.unmeasuredShipped[0]!.priority).toBe("high");

		// 2. Small token/context caps (ignores comments, 0 values, > thresholds, and *.test.ts)
		expect(report.smallTokenCaps.map((c) => `${c.file}:${c.line}:${c.field}=${c.value}`)).toEqual([
			"packages/sample/src/config.ts:3:outputTokens=2048",
			"packages/sample/src/config.ts:4:maxTokens=4096",
			"rotom/extensions/qoder/catalog.mjs:1:contextWindow=32000",
		]);

		// 3. Prompt anti-patterns
		expect(report.promptAntiPatterns.allCapsBoosters).toHaveLength(3);
		expect(report.promptAntiPatterns.allCapsBoosters[0]!.matches).toEqual(["MUST", "ALWAYS"]);
		expect(report.promptAntiPatterns.allCapsBoosters[1]!.matches).toEqual(["CRITICAL", "NEVER"]);
		expect(report.promptAntiPatterns.allCapsBoosters[2]!.matches).toEqual(["IMPORTANT"]);
		expect(report.promptAntiPatterns.fixedCadence.map((c) => c.match)).toEqual([
			"Every 25 tool calls",
			"every 10 tool calls",
		]);
		expect(report.promptAntiPatterns.highProhibitionDensity).toEqual([
			expect.objectContaining({ file: "rotom/extensions/noisy-policy/index.ts", prohibitions: 6 }),
		]);

		// 4. Deferred-tools drift (must catch Browser Devtools even though description says "Browser ... already active")
		expect(report.deferredToolsDrift.status).toBe("drift");
		expect(report.deferredToolsDrift.missingFromSearchTools.map((g) => g.id)).toEqual([
			"browser",
			"computer_use_admin",
		]);

		// 5. Friction summary (stale > 14d AND low-usage < 5)
		expect(report.friction).toMatchObject({
			present: true,
			total: 2,
			unique: 1,
			stale: true,
			lowUsage: true,
			daysSinceLastReport: 41,
		});

		const md = renderUnhobbleMarkdown(report);
		expect(md).toContain("# rotom loop unhobble");
		expect(md).toContain("L-2026-10-10-old-prompt");
		expect(md).toContain("packages/sample/src/config.ts");
		expect(md).toContain("Every 25 tool calls");
		expect(md).toContain("`browser`");
		expect(md).toContain("stale (41d since last report)");
		expect(md).toContain("low-usage (< 5 reports)");
	});

	it("reports ok for deferred tools when search_tools mentions every group or derives them dynamically", async () => {
		const root = await mkdtemp(join(tmpdir(), "loop-unhobble-deferred-"));
		roots.push(root);

		await writeFixtureFile(
			root,
			"rotom/extensions/third-party/deferred-tools/register.ts",
			[
				'export const DEFERRED_TOOL_ROUTING_GUIDELINES = ["Use search_tools for Subagent, Browser Devtools, and Computer Use administration."];',
				"export const DEFERRED_CAPABILITY_GROUPS = [",
				'  { id: "subagent", label: "Subagent", toolNames: ["subagent"] },',
				'  { id: "browser", label: "Browser Devtools", toolNames: ["browser_devtools"] },',
				'  { id: "computer_use_admin", label: "Computer Use administration", toolNames: ["manage_app"] },',
				"] as const;",
				"export function register(pi: any) { pi.registerTool({ name: 'search_tools', description: 'Search tools', promptGuidelines: [...DEFERRED_TOOL_ROUTING_GUIDELINES] }); }",
			].join("\n"),
		);
		const staticOk = auditDeferredToolsDrift(root);
		expect(staticOk.status).toBe("ok");
		expect(staticOk.missingFromSearchTools).toEqual([]);

		await writeFixtureFile(
			root,
			"rotom/extensions/third-party/deferred-tools/register.ts",
			[
				"export const DEFERRED_CAPABILITY_GROUPS = [",
				'  { id: "goal", label: "Goal", toolNames: ["goal_continue"] },',
				'  { id: "subagent", label: "Subagent", toolNames: ["subagent"] },',
				"] as const;",
				'export const DEFERRED_TOOL_ROUTING_GUIDELINES = [`On-demand groups: ${DEFERRED_CAPABILITY_GROUPS.map((g) => g.label).join(", ")}`];',
				"export function register(pi: any) { pi.registerTool({ name: 'search_tools', description: 'Search tools', promptGuidelines: [...DEFERRED_TOOL_ROUTING_GUIDELINES] }); }",
			].join("\n"),
		);
		const dynamicOk = auditDeferredToolsDrift(root);
		expect(dynamicOk.status).toBe("ok");
		expect(dynamicOk.dynamicFromGroups).toBe(true);
		expect(dynamicOk.missingFromSearchTools).toEqual([]);
	});

	it("runs via the loop CLI with both markdown and --json modes", async () => {
		const { root, frictionPath } = await createFixtureRepo();
		const loopBin = resolve(import.meta.dirname, "../bin/loop");
		const jsonRun = await execFileAsync(loopBin, ["unhobble", "--json", "--root", root, "--friction", frictionPath]);
		const parsed = JSON.parse(jsonRun.stdout);
		expect(parsed.schema).toBe(UNHOBBLE_SCHEMA);
		expect(parsed.totals.unmeasuredShipped).toBe(2);
		expect(parsed.totals.smallTokenCaps).toBe(3);
		expect(parsed.totals.deferredToolsMissing).toBe(2);
		expect(parsed.totals.frictionReports).toBe(2);

		const mdRun = await execFileAsync(loopBin, ["unhobble", "--root", root, "--friction", frictionPath]);
		expect(mdRun.stdout).toContain("# rotom loop unhobble");
		expect(mdRun.stdout).toContain("## 4. Deferred-tools drift");

		// Sanity-check standalone helpers do not crash on empty root
		const emptyRoot = await mkdtemp(join(tmpdir(), "loop-unhobble-empty-"));
		roots.push(emptyRoot);
		expect(scanSmallTokenCaps(emptyRoot)).toEqual([]);
		expect(scanPromptAntiPatterns(emptyRoot)).toEqual({
			allCapsBoosters: [],
			fixedCadence: [],
			highProhibitionDensity: [],
		});
		expect(auditDeferredToolsDrift(emptyRoot).status).toBe("missing-file");
	});
});
