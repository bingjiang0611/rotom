import { spawn } from "node:child_process";
import { duration, type Job } from "./jobs.ts";

// Herdr has a closed set of semantic states (idle, working, blocked, done, unknown) and a pane with a job still
// running is genuinely idle for its agent, so a running job is reported as a display-only state label instead. The
// sidebar text then says what the pane is still waiting on while waits, notifications, and rollups keep using the
// semantic state. Metadata is presentation only: it never changes idle/working, so a long job can't make a pane look
// busy forever. `unknown` is labelled too: a local manifest rule can classify the visible job rows as unknown, and
// the label has to stay readable there instead of the sidebar dropping back to a bare state word. `blocked` is left
// alone because a dialog must stay visible.
const SOURCE = "pi-background:herdr";
const LABEL_STATES = ["idle", "done", "working", "unknown"] as const;
const DEFAULT_TTL_MS = 120_000;
// The label shows elapsed time and expires on its own, so a job that keeps running repeats the report this often
const DEFAULT_REFRESH_MS = 30_000;

/** Sidebar text for running jobs: the oldest one's id and elapsed time, plus how many others run. */
export function jobLabel(running: readonly Job[], now: number = Date.now()): string | undefined {
	const oldest = running[0];
	if (!oldest) return undefined;
	const count = running.length === 1 ? "1 job" : `${running.length} jobs`;
	return `● ${count} · ${oldest.id} ${duration(now - oldest.started)}`;
}

export interface HerdrJobLabels {
	/** Reports the running jobs, at most once per refresh while the same jobs keep running. */
	sync(running: readonly Job[]): void;
	/** Waits for the queued reports to be written. */
	flush(): Promise<void>;
	/** Clears the labels so the sidebar stops showing finished jobs before the TTL runs out. */
	dispose(): void;
}

export interface HerdrJobLabelOptions {
	env?: Record<string, string | undefined>;
	runHerdr?: (args: readonly string[]) => void | Promise<void>;
	now?: () => number;
	ttlMs?: number;
	refreshMs?: number;
}

/** The Herdr CLI a report goes through; a session started by Herdr knows its own binary. */
function herdrCli(binPath: string | undefined): (args: readonly string[]) => Promise<void> {
	const bin = binPath && binPath.length > 0 ? binPath : "herdr";
	return (args) =>
		new Promise((resolve) => {
			try {
				const child = spawn(bin, args, { stdio: "ignore" });
				child.on("error", () => resolve());
				child.on("close", () => resolve());
			} catch {
				resolve();
			}
		});
}

/** Returns the reporter only inside a Herdr pane, so other Pi sessions pay nothing. */
export function herdrJobLabels(options: HerdrJobLabelOptions = {}): HerdrJobLabels | undefined {
	const env = options.env ?? process.env;
	const paneId = env.HERDR_PANE_ID;
	if (env.HERDR_ENV !== "1" || !paneId) return undefined;
	const now = options.now ?? Date.now;
	const runHerdr = options.runHerdr ?? herdrCli(env.HERDR_BIN_PATH);
	const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
	const refreshMs = options.refreshMs ?? DEFAULT_REFRESH_MS;
	// No --applies-to-source guard: on a pane whose state comes from Herdr's own screen detection
	// (`herdr agent explain` reports `rule: none`, `fallback_reason`), no `herdr:pi` source owns the
	// pane, so that guard silently drops the labels. `--agent pi` still keeps them off other agents' panes.
	const base = ["pane", "report-metadata", paneId, "--source", SOURCE, "--agent", "pi"];
	let seq = now() * 1000;
	// The last report, so a second of the same run doesn't spawn the CLI again
	let sentJobs = "";
	let sentLabel: string | undefined;
	let sentAt = Number.NEGATIVE_INFINITY;
	let pending: string[] | undefined;
	let draining = false;
	let drain: Promise<void> = Promise.resolve();
	let disposed = false;

	const nextSeq = () => String(seq++);
	const enqueue = (args: string[]): void => {
		pending = args;
		// Only the newest snapshot matters; a report still in flight is not worth repeating
		if (draining) return;
		draining = true;
		drain = (async () => {
			while (pending) {
				const next = pending;
				pending = undefined;
				try {
					await runHerdr(next);
				} catch {
					// Herdr is best effort: the next job change or refresh reports the newest snapshot again
				}
			}
		})().finally(() => {
			draining = false;
		});
	};

	const report = (label: string): string[] => [
		...base,
		...LABEL_STATES.flatMap((state) => ["--state-label", `${state}=${label}`]),
		"--ttl-ms",
		String(ttlMs),
		"--seq",
		nextSeq(),
	];

	const sync = (running: readonly Job[]): void => {
		if (disposed) return;
		const jobs = running.map((job) => job.id).join(",");
		const label = jobLabel(running, now());
		const unchanged = label === sentLabel;
		// The label repeats while the same jobs run, to refresh the TTL and the elapsed time
		if (unchanged || (jobs === sentJobs && now() - sentAt < refreshMs)) return;
		sentJobs = jobs;
		sentLabel = label;
		sentAt = now();
		enqueue(label === undefined ? [...base, "--clear-state-labels", "--seq", nextSeq()] : report(label));
	};

	return {
		sync,
		async flush() {
			while (draining || pending) await drain;
		},
		dispose() {
			if (disposed) return;
			sync([]);
			disposed = true;
		},
	};
}