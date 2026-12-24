import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type KeyId, truncateToWidth, type TuiMouseEvent, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, type Job, MAX_SHOWN_JOBS, SILENT_AFTER_MS, shownCommand } from "./jobs.ts";

export const CLAIMED_JOBS = Symbol.for("pi-tasklist.claimedJobs");

/** The same parts the task list paints under a step that names this job. */
export function jobParts(job: Job, jobsLine: string, now = Date.now()) {
	const silent = now - (job.lastOutput ?? job.started);
	const detail = silent >= SILENT_AFTER_MS
		? ` · no output for ${duration(silent)}`
		: jobsLine === "full" && job.lastLine ? ` · ${job.lastLine}` : "";
	return {
		id: job.id,
		command: shownCommand(job.command),
		elapsed: duration((job.ended ?? now) - job.started),
		detail,
	};
}

function claimedJobIds(): Set<string> {
	const read = (globalThis as Record<symbol, unknown>)[CLAIMED_JOBS];
	if (typeof read !== "function") return new Set();
	const ids = read();
	return ids instanceof Set ? ids : new Set();
}

/** State shared by the jobs line and the job viewer. */
export interface JobsUi {
	// The job open in the viewer, left out of the jobs line meanwhile so it isn't shown twice
	viewing: Job | undefined;
	viewerOpen: boolean;
	// Redraws the jobs line in place; set once the widget is mounted
	redraw: () => void;
}

export interface JobsWidgetDeps {
	ui: JobsUi;
	running: () => Job[];
	jobsLine: () => string;
	moveKey: () => KeyId | undefined;
	hinted: Map<string, () => void>;
	showJob: (args: string, ctx: ExtensionContext) => Promise<void>;
}

// Compact, Claude-Code-style rows instead of pi's default boxes: quiet grey once done, with a dot only while running
// or failed. A branch is "  └ text" in dim, with long and extra lines wrapped under the text instead of at the left edge
export const branch = (theme: any, text: string, head?: string) => ({
	invalidate() {},
	render: (width: number) => [
		...(head ? [truncateToWidth(head, width)] : []),
		...wrapTextWithAnsi(text, Math.max(10, width - 4)).map((line, i) => theme.fg("dim", `${i === 0 ? "  └ " : "    "}${line}`)),
	],
});
// One line, like pi-polish's shell rows; expanded (ctrl+o) shows the whole text, wrapped under the row
export const row = (theme: any, text: string, context: any, full = text) => ({
	invalidate() {},
	render(width: number) {
		const color = context.isError ? "error" : context.executionStarted && context.isPartial ? "accent" : undefined;
		const mark = color ? theme.fg(color, "● ") : "  ";
		const paint = (line: string) => theme.fg(color ? "toolTitle" : "dim", line);
		if (!context.expanded) return [mark + paint(truncateToWidth(text, Math.max(10, width - 2)))];
		return wrapTextWithAnsi(full, Math.max(10, width - 2)).map((line, i) => (i === 0 ? mark : "  ") + paint(line));
	},
});
export const note = (theme: any, result: any, expanded: boolean) => {
	const text = result.content?.map((c: any) => c.text ?? "").join("\n") ?? "";
	// Collapsed: first sentence only ("Started job1"), without the log path
	const short = text.split("\n")[0].split(";")[0];
	return branch(theme, expanded ? text : short);
};

export const jobsWidget = ({ ui, running, jobsLine, moveKey, hinted, showJob }: JobsWidgetDeps, theme: any, ctx: ExtensionContext) => {
	// Maps each rendered job row index to a job id (or "" for the collapsed summary line) so clicks open /jobs
	let rowTargets: string[] = [];
	return {
		invalidate() {},
		handleMouse(event: TuiMouseEvent) {
			if (event.type !== "click" || event.button !== "left" || ui.viewerOpen) return undefined;
			const target = rowTargets[event.y];
			if (target === undefined) return undefined;
			void showJob(target, ctx);
			return { handled: true };
		},
		render(width: number) {
			if (jobsLine() === "off") {
				rowTargets = [];
				return [];
			}
			const claimed = claimedJobIds();
			const live = running().filter((job) => job !== ui.viewing && !claimed.has(job.id));
			const silentFor = (job: Job) => Date.now() - (job.lastOutput ?? job.started);
			let lines: string[];
			if (live.length <= MAX_SHOWN_JOBS) {
				rowTargets = live.map((job) => job.id);
				lines = live.map((job) => {
					const parts = jobParts(job, jobsLine());
					const text = theme.fg("accent", "⏵ ") + theme.fg("toolTitle", `${parts.id} ${parts.command}`) + theme.fg("dim", ` · ${parts.elapsed}${parts.detail}`);
					return truncateToWidth(text, width);
				});
			} else {
				// Past a few jobs, a line each crowds the input, so they share one with just the count, and a warning when
				// some have gone quiet, since they may be stuck; /jobs has the rest
				rowTargets = [""];
				const silent = live.filter((job) => silentFor(job) >= SILENT_AFTER_MS).length;
				const warning = silent ? theme.fg("warning", ` · ${silent} silent for ${SILENT_AFTER_MS / 60_000}m+`) : "";
				lines = [truncateToWidth(theme.fg("accent", "⏵ ") + theme.fg("toolTitle", `${live.length} jobs`) + warning, width)];
			}
			const key = moveKey();
			if (key && hinted.size > 0 && !(globalThis as any)[Symbol.for("pi-polish.showsMoveHint")]) lines.push(theme.fg("dim", `  ${key} to run in background`));
			return lines;
		},
	};
};
