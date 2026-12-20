import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "../third-party/node_modules/jiti/lib/jiti.mjs";
import { TuiAltScreen, TuiMainScreen, visibleWidth } from "../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js";
import { VirtualTerminal } from "../../../packages/rotom-pi/packages/tui/test/virtual-terminal.ts";
import type { Theme } from "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import type { listWidget, taskCard } from "./ui.ts";

const jiti = createJiti(import.meta.url, { alias: {
	"@earendil-works/pi-tui": new URL("../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js", import.meta.url).pathname,
} });
const { listWidget: list, taskCard: card } = await jiti.import<{ listWidget: typeof listWidget; taskCard: typeof taskCard }>("./ui.ts");
const theme = { fg: (_: string, value: string) => value } as Theme;
const view = { paused: false, steps: Array.from({ length: 12 }, (_, index) => ({ title: `Fixture ${index + 1}`, status: "pending" as const })) };

test("fullscreen card covers chat and its visible controls receive SGR clicks after scrolling", async t => {
	const terminal = new VirtualTerminal(64, 10);
	const tui = new TuiAltScreen(terminal);
	const display = { mode: "expanded" as "expanded" | "collapsed" };
	let hide = false;
	const widget = list(theme, () => hide ? undefined : view, () => {
		hide = true;
		const component = card(tui, theme, () => view, mode => {
			if (mode) display.mode = mode;
			hide = false;
			overlay.hide();
		});
		const overlay = tui.showOverlay(component, { anchor: "top-left", width: 60, margin: 1 });
	}, display);
	tui.addChild({ invalidate() {}, render: width => hide ? Array.from({ length: 10 }, () => "x".repeat(width)) : [] });
	tui.addChild(widget);
	tui.start();
	t.after(() => tui.stop());
	const screen = async () => { tui.renderNow(); return await terminal.flushAndGetViewport(); };
	const click = (x: number, y: number) => { terminal.sendInput(`\x1b[<0;${x};${y}M`); terminal.sendInput(`\x1b[<0;${x};${y}m`); };
	const clickVisible = (rows: string[], label: string) => {
		const row = rows.findIndex(line => line.includes(label));
		assert.notEqual(row, -1, label);
		const line = rows[row]!;
		click(visibleWidth(line.slice(0, line.indexOf(label))) + 1, row + 1);
	};
	assert.match((await screen()).join("\n"), /Fixture 1/);
	for (const [label, expected] of [["−", "collapsed"], ["≡", "expanded"]] as const) {
		clickVisible(await screen(), "□");
		const rows = await screen();
		assert.match(rows[1]!, /^x╭─{58}╮x{3}$/);
		assert.match(rows[8]!, /^x╰─{58}╯x{3}$/);
		for (const row of rows.slice(2, 8)) {
			assert.equal(visibleWidth(row), 64);
			assert.match(row, /^x│ .* │x{3}$/);
		}
		assert.match(rows[3]!, /Fixture 1\b/);
		assert.match(rows[6]!, /Fixture 4\b/);
		terminal.sendInput("\x1b[<65;5;4M");
		const scrolled = await screen();
		assert.doesNotMatch(scrolled.join("\n"), /Fixture 1\b/);
		assert.match(scrolled[6]!, /Fixture 5\b/);
		clickVisible(scrolled, label);
		const restored = (await screen()).join("\n");
		assert.equal(tui.hasOverlay(), false);
		assert.equal(display.mode, expected);
		assert.equal(/Fixture 1\b/.test(restored), expected === "expanded");
	}
});

test("real regular renderer can open, scroll and close the card without mouse support", async t => {
	const terminal = new VirtualTerminal(64, 10);
	const tui = new TuiMainScreen(terminal);
	tui.start();
	t.after(() => tui.stop());
	const component = card(tui, theme, () => view, () => overlay.hide());
	const overlay = tui.showOverlay(component, { width: 60, margin: 1 });
	const screen = async () => { tui.renderNow(); return (await terminal.flushAndGetViewport()).join("\n"); };
	assert.match(await screen(), /Fixture 1\b/);
	terminal.sendInput("\x1b[6~");
	assert.match(await screen(), /5–8\/12/);
	terminal.sendInput("\x1b[6~");
	assert.match(await screen(), /Fixture 12/);
	terminal.sendInput("\x03");
	assert.equal(tui.hasOverlay(), false);
});
