import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { copy } from "./copy.ts";
import type { AttachedJob } from "./link.ts";
import type { Step } from "./model.ts";

type Mode = "collapsed" | "expanded";
type Action = Mode | "card" | "done" | "more";
export type ListView = {
	steps: readonly Step[];
	paused: boolean;
	/** Indexes whose in_progress work is a running job named in the title. Those stay filled when the agent is idle. */
	live?: ReadonlySet<number>;
	attached?: ReadonlyMap<number, readonly AttachedJob[]>;
};
type Row = { text: string; action?: Action; depth: 0 | 1; jobId?: string };
const icons = { pending: "○", in_progress: "◉", done: "✓", skipped: "↷", failed: "✗" };
const colors = { pending: "muted", in_progress: "accent", done: "success", skipped: "muted", failed: "error" } as const;
const buttons = [[copy.collapse, "collapsed"], [copy.expand, "expanded"], [copy.card, "card"]] as const;

export function stepLine(step: Step, theme: Theme, paused = false): string {
	const status = paused && step.status === "in_progress" ? "pending" : step.status;
	return theme.fg(colors[status], `${icons[status]} ${step.title}`);
}

export function jobLine(job: AttachedJob, theme: Theme): string {
	return theme.fg("accent", "⏵ ") + theme.fg("toolTitle", `${job.id} ${job.command}`) + theme.fg("dim", ` · ${job.elapsed}${job.detail}`);
}

function treePrefix(rows: readonly Row[], index: number): string {
	const depth = rows[index]?.depth ?? 0;
	let last = true;
	for (let next = index + 1; next < rows.length; next++) {
		if (rows[next].depth < depth) break;
		if (rows[next].depth === depth) {
			last = false;
			break;
		}
	}
	const elbow = last ? "└ " : "├ ";
	if (depth === 0) return elbow;
	let parentContinues = false;
	for (let next = index + 1; next < rows.length; next++) if (rows[next].depth === 0) {
		parentContinues = true;
		break;
	}
	return `${parentContinues ? "│ " : "  "}${elbow}`;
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
	options: { mode: Mode; claim?: (ids: ReadonlySet<string>) => void; openJob?: (id: string) => void }): Component {
	let showDone = false;
	let showMore = false;
	let rows: Row[] = [];
	let title: ReturnType<typeof header> | undefined;
	return {
		invalidate() {},
		render(width) {
			rows = [];
			title = undefined;
			const claimed = new Set<string>();
			const current = view();
			if (!current) {
				options.claim?.(claimed);
				return [];
			}
			const { steps, paused } = current;
			const summary = options.mode === "collapsed" ? steps.filter(step => step.status === "in_progress").map(step => step.title).join(" · ") : "";
			title = header(current, options.mode, width, theme, summary);
			if (options.mode === "expanded") {
				const done = steps.flatMap((step, index) => step.status === "done" ? [{ step, index }] : []);
				const pending = steps.flatMap((step, index) => step.status === "pending" ? [{ step, index }] : []);
				const push = (step: Step, index: number) => {
					rows.push({ text: stepLine(step, theme, paused && !current.live?.has(index)), depth: 0 });
					for (const job of current.attached?.get(index) ?? []) {
						rows.push({ text: jobLine(job, theme), depth: 1, jobId: job.id });
						claimed.add(job.id);
					}
				};
				if (done.length) rows.push({ text: theme.fg("success", copy.done(done.length)), action: "done", depth: 0 });
				if (showDone) for (const item of done) push(item.step, item.index);
				steps.forEach((step, index) => {
					if (step.status !== "done" && step.status !== "pending") push(step, index);
				});
				for (const item of pending.slice(0, showMore ? undefined : 2)) push(item.step, item.index);
				if (pending.length > 2) rows.push({ text: theme.fg("muted", showMore ? copy.less : copy.more(pending.length - 2)), action: "more", depth: 0 });
			}
			options.claim?.(claimed);
			return [title.text, ...rows.map((row, index) => truncateToWidth(` ${treePrefix(rows, index)}${row.text}`, width))];
		},
		handleMouse(event) {
			if (!title || (event.type !== "press" && event.type !== "click") || event.button !== "left") return;
			const row = event.y === 0 ? undefined : rows[event.y - 1];
			if (row?.jobId) {
				if (event.type === "press") return { handled: true, render: false };
				options.openJob?.(row.jobId);
				return { handled: true };
			}
			const action: Action | undefined = event.y === 0 ? title.controls[title.actionAt(event.x)]?.[1] : row?.action;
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
			const lines = current.steps.slice(start, start + page).map((step, offset) => stepLine(step, theme, current.paused && !current.live?.has(start + offset)));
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
