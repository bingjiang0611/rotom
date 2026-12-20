import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { copy } from "./copy.ts";
import type { Step } from "./model.ts";

type Mode = "collapsed" | "expanded";
type Action = Mode | "card" | "done" | "more";
export type ListView = { steps: readonly Step[]; paused: boolean };
type Row = { text: string; action?: Action };
const icons = { pending: "○", in_progress: "◉", done: "✓", skipped: "↷", failed: "✗" };
const colors = { pending: "muted", in_progress: "accent", done: "success", skipped: "muted", failed: "error" } as const;
const buttons = [[copy.collapse, "collapsed"], [copy.expand, "expanded"], [copy.card, "card"]] as const;

export function stepLine(step: Step, theme: Theme, paused = false): string {
	const status = paused && step.status === "in_progress" ? "pending" : step.status;
	return theme.fg(colors[status], `${icons[status]} ${step.title}`);
}

function header(view: ListView, mode: Mode | "card", width: number, theme: Theme, summary = "") {
	const { steps, paused } = view;
	const count = (status: Step["status"]) => steps.filter(step => step.status === status).length;
	const done = count("done"), failed = count("failed"), skipped = count("skipped");
	const controls = buttons.filter(([, action]) => mode !== "card" || action !== "card");
	const keys = controls.map(([label, action]) => theme.fg(action === mode ? "accent" : "muted", label)).join(" ");
	const keysWidth = visibleWidth(keys);
	const leftWidth = Math.max(0, width - keysWidth);
	const dot = paused ? "◌" : steps.some(step => step.status === "in_progress") ? "●" : "○";
	const title = `${dot} ${copy.title}${paused ? ` · ${copy.paused}` : ""}`;
	const meter = `${done}/${steps.length}${failed ? ` · ${copy.failed(failed)}` : ""}${skipped ? ` · ${copy.skipped(skipped)}` : ""}`;
	const cells = leftWidth >= 62 ? 8 : leftWidth >= 44 ? 4 : 0;
	const filled = steps.length ? Math.floor(cells * (done + failed + skipped) / steps.length) : 0;
	const progress = "━".repeat(filled) + "─".repeat(cells - filled);
	const base = [title, progress, meter, summary].filter(Boolean).join("  ");
	const text = truncateToWidth(theme.fg(paused ? "warning" : "accent", base), Math.max(0, leftWidth - 1));
	return {
		text: truncateToWidth(text + " ".repeat(Math.max(0, leftWidth - visibleWidth(text))) + keys, width),
		actionAt: (x: number) => keysWidth > width ? -1 : controls.findIndex((_, i) => x === leftWidth + 2 * i),
		controls,
	};
}

export function listWidget(theme: Theme, view: () => ListView | undefined, openCard: () => void,
	options: { mode: Mode }): Component {
	let showDone = false;
	let showMore = false;
	let rows: Row[] = [];
	let title: ReturnType<typeof header> | undefined;
	return {
		invalidate() {},
		render(width) {
			rows = [];
			title = undefined;
			const current = view();
			if (!current) return [];
			const { steps, paused } = current;
			const summary = options.mode === "collapsed" ? steps.filter(step => step.status === "in_progress").map(step => step.title).join(" · ") : "";
			title = header(current, options.mode, width, theme, summary);
			if (options.mode === "expanded") {
				const done = steps.filter(step => step.status === "done");
				const pending = steps.filter(step => step.status === "pending");
				const line = (step: Step) => ({ text: stepLine(step, theme, paused) });
				if (done.length) rows.push({ text: theme.fg("success", copy.done(done.length)), action: "done" });
				if (showDone) rows.push(...done.map(line));
				rows.push(...steps.filter(step => step.status !== "done" && step.status !== "pending").map(line));
				rows.push(...pending.slice(0, showMore ? undefined : 2).map(line));
				if (pending.length > 2) rows.push({ text: theme.fg("muted", showMore ? copy.less : copy.more(pending.length - 2)), action: "more" });
			}
			return [title.text, ...rows.map(({ text }, i) => truncateToWidth(` ${i === rows.length - 1 ? "└" : "├"} ${text}`, width))];
		},
		handleMouse(event) {
			if (!title || (event.type !== "press" && event.type !== "click") || event.button !== "left") return;
			const action: Action | undefined = event.y === 0 ? title.controls[title.actionAt(event.x)]?.[1] : rows[event.y - 1]?.action;
			if (event.type === "press") return action ? { handled: true, render: false } : undefined;
			switch (action) {
				case "collapsed": case "expanded": options.mode = action; break;
				case "card": openCard(); break;
				case "done": showDone = !showDone; break;
				case "more": showMore = !showMore; break;
				default: return;
			}
			return { handled: true };
		},
	};
}

export const taskCardMargin = 1;

export function taskCard(tui: TUI, theme: Theme, view: () => ListView, close: (mode?: Mode) => void): Component {
	let start = 0;
	const inset = 2; // side border and one space
	const pageSize = () => Math.max(1, tui.terminal.rows - 2 * taskCardMargin - 4); // borders, title and footer
	const move = (delta: number) => {
		start = Math.max(0, Math.min(start + delta, view().steps.length - pageSize()));
		tui.requestRender();
	};
	let title: ReturnType<typeof header> | undefined;
	return {
		invalidate() {},
		render(width) {
			const inner = width - 2 * inset;
			if (inner < 0) {
				title = undefined;
				return [" ".repeat(width)];
			}
			const current = view();
			const page = pageSize();
			start = Math.max(0, Math.min(start, current.steps.length - page));
			title = header(current, "card", inner, theme);
			const lines = current.steps.slice(start, start + page).map(step => stepLine(step, theme, current.paused));
			const position = lines.length ? copy.cardPosition(start + 1, start + lines.length, current.steps.length) : "";
			const footer = theme.fg("muted", `${position}  ${copy.cardHelp}`.trim());
			const edge = "─".repeat(width - 2);
			const row = (line: string) => {
				const text = truncateToWidth(line, inner);
				return `│ ${text}\x1b[0m${" ".repeat(inner - visibleWidth(text))} │`;
			};
			return [`╭${edge}╮`, ...[title.text, ...(lines.length ? lines : [copy.empty]), footer].map(row), `╰${edge}╯`];
		},
		handleInput(data) {
			if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "ctrl+c")) close();
			else if (matchesKey(data, "up")) move(-1);
			else if (matchesKey(data, "down")) move(1);
			else if (matchesKey(data, "pageUp")) move(-pageSize());
			else if (matchesKey(data, "pageDown")) move(pageSize());
		},
		handleMouse(event: TuiMouseEvent) {
			if (event.type === "wheel" && event.wheelDelta) {
				move(event.wheelDelta);
				return { handled: true };
			}
			if (title && (event.type === "press" || event.type === "click") && event.button === "left" && event.y === 1) {
				const mode = title.controls[title.actionAt(event.x - inset)]?.[1];
				if (mode === "collapsed" || mode === "expanded") {
					if (event.type === "press") return { handled: true, render: false };
					close(mode);
					return { handled: true };
				}
			}
		},
	};
}
