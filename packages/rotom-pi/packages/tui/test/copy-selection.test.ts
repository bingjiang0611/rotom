import assert from "node:assert";
import { describe, it } from "node:test";
import { Markdown } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function createCopyTui(width: number, height: number) {
	const terminal = new VirtualTerminal(width, height);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	return { terminal, copied, tui };
}

async function dragAndCopy(
	terminal: VirtualTerminal,
	from: { col: number; row: number },
	to: { col: number; row: number },
): Promise<void> {
	terminal.sendInput(`\x1b[<0;${from.col + 1};${from.row + 1}M`);
	terminal.sendInput(`\x1b[<32;${to.col + 1};${to.row + 1}M`);
	terminal.sendInput(`\x1b[<0;${to.col + 1};${to.row + 1}m`);
	await terminal.waitForRender();
}

describe("TuiAltScreen copy selection", () => {
	it("joins soft-wrapped text without inserting newlines", async () => {
		const { terminal, copied, tui } = createCopyTui(10, 4);
		const text = "abcdefghijklmnopqrst";
		tui.addChild(new Text(text, 0, 0));
		tui.start();
		await terminal.waitForRender();

		await dragAndCopy(terminal, { col: 0, row: 0 }, { col: 9, row: 1 });

		assert.deepStrictEqual(copied, [text]);
		tui.stop();
	});

	it("restores the dropped space when copying a word-wrapped line", async () => {
		const { terminal, copied, tui } = createCopyTui(10, 4);
		const text = "alpha beta gamma";
		tui.addChild(new Text(text, 0, 0));
		tui.start();
		await terminal.waitForRender();

		await dragAndCopy(terminal, { col: 0, row: 0 }, { col: 5, row: 1 });

		assert.deepStrictEqual(copied, [text]);
		tui.stop();
	});

	it("copies wrapped markdown code lines as one logical line", async () => {
		const width = 12;
		const { terminal, copied, tui } = createCopyTui(width, 12);
		const url = `https://example.com/${"a".repeat(30)}`;
		const markdown = new Markdown(`\`\`\`json\n{\n  "url": "${url}"\n}\n\`\`\``, 0, 0, defaultMarkdownTheme);
		const rowCount = markdown.render(width).length;
		tui.addChild(markdown);
		tui.start();
		await terminal.waitForRender();

		await dragAndCopy(terminal, { col: 0, row: 0 }, { col: width - 1, row: rowCount - 1 });

		assert.strictEqual(copied.length, 1);
		assert.ok(copied[0]!.includes(url));
		assert.ok(copied[0]!.includes("\n  }\n```"));
		tui.stop();
	});

	it("does not append a trailing newline when the selection ends on a blank row", async () => {
		const { terminal, copied, tui } = createCopyTui(10, 4);
		tui.addChild(new Text("alpha\nbeta\n", 0, 0));
		tui.start();
		await terminal.waitForRender();

		await dragAndCopy(terminal, { col: 0, row: 0 }, { col: 0, row: 2 });

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		tui.stop();
	});
});
