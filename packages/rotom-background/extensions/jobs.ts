import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export const TAIL_LINES = 20;
export const SCROLL_LINES = 1000;
export const TAIL_BYTES = 64 * 1024;
// A bash command still running after this long moves to the background, so it no longer blocks the turn
export const AUTO_BACKGROUND_SECS = 120;
export const WAKE_DEBOUNCE_MS = 1000;
export const MAX_WAKES = 10;
export const MAX_SHOWN_JOBS = 3;
// A running job silent this long shows how long it has been quiet, since it may be stuck
export const SILENT_AFTER_MS = 10 * 60_000;
// Finished jobs listed by /jobs; older ones stay reachable as /jobs <id>
export const MAX_LISTED_FINISHED = 10;
// How long a bash command runs before the jobs line offers ctrl+b, so quick commands don't flash it
export const HINT_AFTER_MS = 3000;
// How long finished results wait for jobs started alongside them before Pi is woken anyway
export const GROUP_HOLD_MS = 2 * 60_000;
// Minutes a non-interactive run waits for running jobs before it exits anyway, unless settings.json sets "exitWait"
export const EXIT_WAIT_MINUTES = 30;
// How often that wait looks again, short enough to notice a finishing job straight away
export const SETTLE_POLL_MS = 250;

export interface Job {
	id: string;
	command: string;
	log: string;
	started: number;
	controller: AbortController;
	status: "running" | "exited" | "killed" | "failed";
	exitCode?: number | null;
	ended?: number;
	// The latest output line, shown while the job runs
	lastLine?: string;
	// When the job last printed anything
	lastOutput?: number;
	// The turn that started the job; jobs from the same turn are reported together
	group: number;
	// Started with wake_on, so it may run indefinitely and doesn't hold back the others
	watched: boolean;
}

/** Reads up to the last lines from the final TAIL_BYTES of a log file without loading the whole file. */
export function tail(path: string, lines: number): string {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return "(no output)";
	}
	try {
		const size = fstatSync(fd).size;
		if (size === 0) return "(no output)";
		const start = Math.max(0, size - TAIL_BYTES);
		const buf = Buffer.alloc(size - start);
		let text = buf.subarray(0, readSync(fd, buf, 0, buf.length, start)).toString("utf8");
		// Start on a full line when the read began mid-line
		if (start > 0) {
			const nl = text.indexOf("\n");
			if (nl >= 0) text = text.slice(nl + 1);
		}
		return text.trimEnd().split("\n").slice(-lines).join("\n") || "(no output)";
	} finally {
		closeSync(fd);
	}
}

/** 45s, 12m30s, or 1h20m once seconds no longer matter. */
export function duration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m${s % 60}s`;
	return `${Math.floor(s / 3600)}h${Math.floor(s / 60) % 60}m`;
}

export function elapsed(job: Job): string {
	return duration((job.ended ?? Date.now()) - job.started);
}

export type JobLifecycleState = "running" | "exited" | "failed" | "killed";

/** Structured lifecycle carried in tool-result and background-job message `details`; never carries output. */
export interface JobLifecycleDetails {
	id: string;
	state: JobLifecycleState;
	exitCode?: number;
	elapsed: string;
}

/** Tool-result `details` when a bash command moves to the background. */
export interface BackgroundJobToolDetails {
	id: string;
	log: string;
	job: JobLifecycleDetails;
}

/** Reports the job state proven right now; a null/unknown exit code is omitted, not reported as zero. */
export function jobDetails(job: Pick<Job, "id" | "status" | "exitCode" | "started" | "ended">, now = Date.now()): JobLifecycleDetails {
	const exitCode = typeof job.exitCode === "number" && Number.isFinite(job.exitCode) ? job.exitCode : undefined;
	return {
		id: job.id,
		state: job.status,
		...(exitCode !== undefined ? { exitCode } : {}),
		elapsed: duration((job.ended ?? now) - job.started),
	};
}

export function state(job: Job): string {
	return job.status === "exited" ? `exit ${job.exitCode}` : job.status;
}

export function summary(job: Job): string {
	return `${job.id} [${state(job)}, ${elapsed(job)}] ${job.command}\n  log: ${job.log}`;
}

/** An output line as a terminal would last have shown it: without escape codes or control characters, and a progress bar redrawn with \r in its latest state only. */
export function cleanLine(line: string): string {
	const shown = stripTerminalSequences(line).split("\r").filter((part) => part.trim()).at(-1) ?? "";
	return shown.replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trimEnd();
}

/** The part of a command worth showing: its first line, without a leading cd, with a script path shortened to its name and at most 50 characters. */
export function shownCommand(command: string): string {
	const shown = command
		.split("\n")[0]
		.replace(/^\s*(cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*)+/, "")
		// Leading settings such as PYTHONPATH=/some/src, which the path shortening below would cut at their last /
		.replace(/^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/, "")
		.replace(/^\S*\/(?=[^\s/]+(\s|$))/, "");
	return shown.length > 50 ? `${shown.slice(0, 49)}…` : shown;
}

/** Compiles wake_on, accepting Python's (?i) prefix that models often write but JavaScript only takes as a flag. */
export function wakePattern(source: string): RegExp {
	const insensitive = source.startsWith("(?i)");
	return new RegExp(insensitive ? source.slice(4) : source, insensitive ? "i" : "");
}
