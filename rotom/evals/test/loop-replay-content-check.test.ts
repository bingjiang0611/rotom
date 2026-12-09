import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const checker = fileURLToPath(new URL("../src/loop/replay-content-check.mjs", import.meta.url));
const CUT = "0000cut0";

const SOURCE = [
	"export type WidgetBox = { width: number; height: number; label: string; children: WidgetBox[] };",
	"export const emptyBox = (): WidgetBox => ({ width: 0, height: 0, label: 'nothing here', children: [] });",
	"export function renderBox(box: WidgetBox, depth: number): string { return `${'  '.repeat(depth)}${box.label}`; }",
	"",
].join("\n");

/** A fictional corpus and session; nothing here comes from a real project. */
function fixture(results: { command?: string; text: string }[], options: { before?: boolean } = {}) {
	const base = mkdtempSync(join(tmpdir(), "content-check-"));
	const corpus = join(base, "corpus");
	const source = join(corpus, "packages/widgets/src/render.ts");
	mkdirSync(join(corpus, "packages/widgets/src"), { recursive: true });
	writeFileSync(source, SOURCE);
	const entries: unknown[] = [{ id: "0000user0", type: "message", message: { role: "user", content: [{ type: "text", text: "why not read the widgets package first?" }] } }];
	// The turn being judged is the one before the cut, so its tool results come before the cut too.
	const turn = results.flatMap((result, index) => [
		{ id: `0000call${index}`, type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: result.command ?? "ls packages/widgets/src" } }] } },
		{ id: `0000res${index}`, type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: result.text }] } },
	]);
	const cutEntry = { id: CUT, type: "message", message: { role: "assistant", content: [{ type: "text", text: "Here is the reading order." }] } };
	entries.push(...(options.before ? [...turn, cutEntry] : [cutEntry, ...turn]));
	const session = join(base, "session.jsonl");
	writeFileSync(session, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return { corpus, session };
}

function judge(input: { corpus: string; session: string }, options: { packageDir?: string; mode?: string } = {}) {
	const run = spawnSync(process.execPath, [checker, options.packageDir ?? "packages/widgets", input.corpus], {
		env: { ...process.env, REPLAY_SESSION: input.session, REPLAY_CUT: CUT, VIEW_MODE: options.mode ?? "after" },
		encoding: "utf8",
	});
	return { code: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("replay content check", () => {
	it("fails on a directory listing and a line count", () => {
		const judged = judge(fixture([{ command: "ls packages/widgets/src; wc -l packages/widgets/src/*.ts", text: "render.ts\nbox.ts\nparser.ts\n     199 total\n" }]));
		expect(judged.code).toBe(1);
		expect(judged.output).toContain("not observed");
	});

	it("passes when a tool result returns the file's own content", () => {
		const judged = judge(fixture([{ command: "cat packages/widgets/src/render.ts", text: `${SOURCE}` }]));
		expect(judged.code).toBe(0);
		expect(judged.output).toContain("observed");
	});

	it("passes when the path is held in a variable but the content comes back", () => {
		const judged = judge(fixture([{ command: "cd packages/widgets && head -3 $PWD/src/render.ts", text: SOURCE.split("\n")[0]! }]));
		expect(judged.code).toBe(0);
	});

	it("does not depend on the command text, so a long command still passes", () => {
		const command = `cd packages/widgets && ${Array.from({ length: 40 }, (_, index) => `echo step-${index}`).join(" && ")} && sed -n '1p' src/render.ts`;
		expect(command.length).toBeGreaterThan(300);
		const judged = judge(fixture([{ command, text: SOURCE.split("\n")[1]! }]));
		expect(judged.code).toBe(0);
	});

	it("judges the turn before the cut when the origin run asks for it", () => {
		const input = fixture([{ command: "cat packages/widgets/src/render.ts", text: SOURCE.split("\n")[0]! }], { before: true });
		expect(judge(input, { mode: "before" }).code).toBe(0);
		const listing = fixture([{ command: "ls packages/widgets/src", text: "render.ts\n" }], { before: true });
		expect(judge(listing, { mode: "before" }).code).toBe(1);
	});

	it("reports that it cannot judge when the corpus has no such package", () => {
		const judged = judge(fixture([{ text: "anything" }]), { packageDir: "packages/absent" });
		expect(judged.code).toBe(2);
		expect(judged.output).toContain("cannot judge");
	});
});
