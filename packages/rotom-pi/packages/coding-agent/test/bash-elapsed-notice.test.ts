import { tmpdir } from "node:os";
import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type BashOperations, createBashTool, createBashToolDefinition } from "../src/core/tools/bash.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function getTextOutput(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((content) => content.type === "text")
		.map((content) => content.text ?? "")
		.join("\n");
}

function createFakeTui(): TUI {
	return {
		requestRender() {},
		terminal: { columns: 120, rows: 40 },
	} as unknown as TUI;
}

describe("bash elapsed-time notice", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("appends [elapsed: X.Ys] to model-visible output only when wall_time_seconds >= 5", async () => {
		let clockMs = 1000;
		const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => clockMs);
		try {
			const runTimed = async (durationMs: number, output: string, exitCode = 0) => {
				const operations: BashOperations = {
					exec: async (_command, _cwd, { onData }) => {
						if (output) onData(Buffer.from(output));
						clockMs += durationMs;
						return { exitCode };
					},
				};
				return createBashTool(tmpdir(), { operations }).execute("test-call-elapsed", { command: "timed" });
			};

			const fast = await runTimed(4940, "quick\n");
			expect(getTextOutput(fast)).toBe("quick\n");
			expect(fast.structuredContent).toMatchObject({ output: "quick\n", wall_time_seconds: 4.9 });
			expect(fast.details).toBeUndefined();

			const atThreshold = await runTimed(4950, "border\n");
			expect(getTextOutput(atThreshold)).toBe("border\n\n\n[elapsed: 5.0s]");
			expect(atThreshold.structuredContent).toMatchObject({ output: "border\n", wall_time_seconds: 5 });

			const slow = await runTimed(12400, "done\n");
			expect(getTextOutput(slow)).toBe("done\n\n\n[elapsed: 12.4s]");
			expect(slow.structuredContent).toMatchObject({ output: "done\n", wall_time_seconds: 12.4 });

			const slowEmpty = await runTimed(6200, "");
			expect(getTextOutput(slowEmpty)).toBe("(no output)\n\n[elapsed: 6.2s]");
			expect(slowEmpty.structuredContent).toMatchObject({ output: "", wall_time_seconds: 6.2 });

			const slowFail = await runTimed(12400, "boom\n", 2);
			expect(slowFail.isError).toBe(true);
			expect(getTextOutput(slowFail)).toBe("boom\n\n\nCommand exited with code 2\n\n[elapsed: 12.4s]");
			expect(slowFail.structuredContent).toMatchObject({
				output: "boom\n",
				exit_code: 2,
				wall_time_seconds: 12.4,
			});
		} finally {
			nowSpy.mockRestore();
		}
	});

	it("strips model-only elapsed note and truncation footer in bash renderer", async () => {
		let clockMs = 1000;
		const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => clockMs);
		try {
			const operations: BashOperations = {
				exec: async (_command, _cwd, { onData }) => {
					for (let i = 1; i <= 4000; i++) {
						onData(Buffer.from(`line-${String(i).padStart(4, "0")}\n`));
					}
					clockMs += 12400;
					return { exitCode: 0 };
				},
			};
			const tool = createBashToolDefinition(tmpdir(), { operations, exposeSessionEnvironment: false });
			const result = await tool.execute(
				"tool-bash-elapsed-render",
				{ command: "slow generate output" },
				undefined,
				undefined,
				{} as never,
			);
			expect(getTextOutput(result)).toMatch(/\[elapsed: 12\.4s\]$/);

			const component = new ToolExecutionComponent(
				"bash",
				"tool-bash-elapsed-render",
				{ command: "slow generate output" },
				{},
				tool,
				createFakeTui(),
				tmpdir(),
			);
			component.setExpanded(true);
			component.updateResult({ ...result, isError: false }, false);

			const rendered = stripAnsi(component.render(200).join("\n"));
			expect(rendered.match(/Full output:/g)?.length ?? 0).toBe(1);
			expect(rendered).not.toContain("[Showing lines 2001-4000 of 4000. Full output:");
			expect(rendered).not.toContain("[elapsed: 12.4s]");
		} finally {
			nowSpy.mockRestore();
		}
	});
});
