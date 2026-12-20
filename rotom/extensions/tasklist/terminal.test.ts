import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "../third-party/node_modules/jiti/lib/jiti.mjs";
import { TuiAltScreen, TuiMainScreen } from "../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js";
import { VirtualTerminal } from "../../../packages/rotom-pi/packages/tui/test/virtual-terminal.ts";
import type { Theme } from "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import type { listWidget, taskCard } from "./ui.ts";

const jiti = createJiti(import.meta.url, { alias: {
	"@earendil-works/pi-tui": new URL("../../runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js", import.meta.url).pathname,
} });
const { listWidget: list, taskCard: card } = await jiti.import<{ listWidget: typeof listWidget; taskCard: typeof taskCard }>("./ui.ts");
const theme = { fg: (_: string, value: string) => value } as Theme;
const view = { paused: false, steps: Array.from({ length: 12 }, (_, index) => ({ title: `Fixture ${index + 1}`, status: "pending" as const })) };

test("real fullscreen renderer routes SGR clicks to list and card; wheel scrolls the card", async t => {
	const terminal = new VirtualTerminal(64, 10);
	const tui = new TuiAltScreen(terminal);
	const display = { mode: "expanded" as "expanded" | "collapsed" };
	let hide = false;
	let closed = false;
	const widget = list(theme, () => hide ? undefined : view, () => {
		hide = true;
		const component = card(tui, theme, () => view, mode => {
			if (mode) display.mode = mode;
			hide = false;
			closed = true;
			overlay.hide();
		});
		const overlay = tui.showOverlay(component, { anchor: "top-left", width: 64 });
	}, display);
	tui.addChild(widget);
	tui.start();
	t.after(() => tui.stop());
	const screen = async () => { tui.renderNow(); return (await terminal.flushAndGetViewport()).join("\n"); };
	const click = (x: number, y: number) => { terminal.sendInput(`\x1b[<0;${x};${y}M`); terminal.sendInput(`\x1b[<0;${x};${y}m`); };
	assert.match(await screen(), /Fixture 1/);
	click(60, 1);
	assert.doesNotMatch(await screen(), /Fixture 1/);
	click(62, 1);
	assert.match(await screen(), /Fixture 1/);
	click(64, 1);
	assert.match(await screen(), /Fixture 6/);
	terminal.sendInput("\x1b[<65;5;3M");
	assert.doesNotMatch(await screen(), /Fixture 1\b/);
	click(62, 1);
	assert.equal(closed, true);
	assert.doesNotMatch(await screen(), /Fixture \d/);
});

test("real regular renderer can open, scroll and close the card without mouse support", async t => {
	const terminal = new VirtualTerminal(64, 10);
	const tui = new TuiMainScreen(terminal);
	tui.start();
	t.after(() => tui.stop());
	const component = card(tui, theme, () => view, () => overlay.hide());
	const overlay = tui.showOverlay(component, { width: 60 });
	const screen = async () => { tui.renderNow(); return (await terminal.flushAndGetViewport()).join("\n"); };
	assert.match(await screen(), /Fixture 1/);
	terminal.sendInput("\x1b[6~");
	assert.match(await screen(), /Fixture 12/);
	terminal.sendInput("\x03");
	assert.equal(tui.hasOverlay(), false);
});
