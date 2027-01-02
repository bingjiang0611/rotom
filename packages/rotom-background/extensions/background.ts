import { createWriteStream } from "node:fs";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, type KeyId, matchesKey } from "@earendil-works/pi-tui";
import {
	AUTO_BACKGROUND_SECS,
	cleanLine,
	duration,
	elapsed,
	EXIT_WAIT_MINUTES,
	GROUP_HOLD_MS,
	HINT_AFTER_MS,
	type Job,
	type BackgroundJobToolDetails,
	jobDetails,
	type JobLifecycleDetails,
	MAX_WAKES,
	SETTLE_POLL_MS,
	summary,
	TAIL_BYTES,
	TAIL_LINES,
	tail,
	WAKE_DEBOUNCE_MS,
} from "./jobs.ts";
import { branch, jobParts, jobsWidget, type JobsUi } from "./render.ts";
import { MovedToBackground } from "./through-bash.ts";
import { registerJobTools } from "./tools.ts";
import { registerJobViewer } from "./viewer.ts";
import { jobLogDirectory, openJobLog } from "./log-file.ts";

export default function (pi: ExtensionAPI) {
	const jobs = new Map<string, Job>();
	let next = 1;

	// While Pi is working, the message is steered in before its next step instead of following up after the whole run,
	// which for a long run left results hours late and woke Pi once per stale message when the run ended.
	// triggerWakes counts those that ask for a turn, so a non-interactive run knows one is queued for it
	let triggerWakes = 0;
	// Jobs that have ended but not reported yet: the report waits for the log to close, so the exit wait must too
	let ending = 0;
	const wake = (content: string, details: { headline: string; last: string; error: boolean; job?: JobLifecycleDetails }, triggerTurn = true) => {
		if (triggerTurn) triggerWakes++;
		return pi.sendMessage({ customType: "background-job", content, display: true, details }, { triggerTurn, deliverAs: "steer" });
	};

	// Jobs started in the same turn usually belong together, like several benchmarks to compare. While some of them
	// still run, a successful one's result is added to the conversation without waking Pi, so it answers once at the
	// end instead of after each job. A job that runs on too long doesn't hold the others back for more than GROUP_HOLD_MS.
	let turn = 0;
	pi.on("turn_start", async () => {
		turn++;
	});
	const holds = new Map<number, NodeJS.Timeout>();
	const runningInGroup = (job: Job) =>
		[...jobs.values()].filter((other) => other !== job && other.group === job.group && other.status === "running" && !other.watched);
	const report = (job: Job, content: string, details: { headline: string; last: string; error: boolean; job?: JobLifecycleDetails }) => {
		const others = job.watched ? [] : runningInGroup(job);
		// Only Pi stops jobs, with job_stop, so it already knows; the message is added without waking it again
		if (job.status === "killed") {
			if (others.length === 0) {
				clearTimeout(holds.get(job.group));
				holds.delete(job.group);
			}
			return wake(content, details, false);
		}
		// A failure wakes Pi straight away, so it can react before the rest of the group finishes
		if (others.length === 0 || details.error) {
			clearTimeout(holds.get(job.group));
			holds.delete(job.group);
			return wake(content, details);
		}
		wake(`${content}\n(Still running from the same turn: ${others.map((other) => other.id).join(", ")}; you'll be woken when they finish.)`, details, false);
		if (holds.has(job.group)) return;
		holds.set(job.group, setTimeout(() => {
			holds.delete(job.group);
			const still = runningInGroup(job);
			if (still.length === 0) return;
			wake(`Background jobs from the same turn are still running after ${GROUP_HOLD_MS / 60_000} minutes: ${still.map((other) => other.id).join(", ")}. The results of the ones that finished are above; you'll get a message when each of these finishes.`, {
				headline: `${still.map((other) => other.id).join(", ")} still running`,
				last: "",
				error: false,
			});
		}, GROUP_HOLD_MS));
	};

	// Wakes the agent with output lines matching pattern, batched per second and capped per job
	const watcher = (job: Job, pattern: RegExp) => {
		let partial = "";
		let pending: string[] = [];
		let timer: NodeJS.Timeout | undefined;
		let wakes = 0;
		const flush = () => {
			timer = undefined;
			// Once the job has ended, its final message carries the log tail instead
			if (job.status !== "running") return;
			wakes++;
			const capped = wakes === MAX_WAKES ? `\n(Reached ${MAX_WAKES} wake-ups; further matches are ignored, use job_status to check.)` : "";
			wake(`Background job ${job.id} output matched /${pattern.source}/ (still running):\n${pending.slice(-TAIL_LINES).join("\n")}${capped}`, {
				headline: `${job.id} matched /${pattern.source}/`,
				last: pending[pending.length - 1] ?? "",
				error: false,
			});
			pending = [];
		};
		return (data: Buffer) => {
			if (wakes >= MAX_WAKES) return;
			const lines = (partial + data.toString("utf8")).split(/\r?\n|\r/);
			partial = lines.pop() ?? "";
			const hits = lines.filter((line) => pattern.test(line));
			if (hits.length === 0) return;
			pending.push(...hits);
			timer ??= setTimeout(flush, WAKE_DEBOUNCE_MS);
		};
	};

	// One line per running job above the input, with its elapsed time and latest output
	const running = () => [...jobs.values()].filter((job) => job.status === "running");
	// "full" (the default), "compact" without the output, or "off", set with "background": { "jobs": ... } in pi's settings.json
	const jobsLine = () => (pi.getSettings() as { background?: { jobs?: string } }).background?.jobs ?? "full";
	// Set with "background": { "exitWait": <minutes> }; 0 waits with no limit, for very long jobs, as opencode run does
	const exitWaitMs = () => {
		const minutes = (pi.getSettings() as { background?: { exitWait?: unknown } }).background?.exitWait;
		if (typeof minutes !== "number" || minutes < 0) return EXIT_WAIT_MINUTES * 60_000;
		return minutes === 0 ? Infinity : minutes * 60_000;
	};
	// Shortcut that moves a running bash command to the background, set with "background": { "key": ... } ("off" disables it)
	const moveKey = (): KeyId | undefined => {
		const raw = (pi.getSettings() as { background?: { key?: unknown } }).background?.key;
		if (raw === false) return undefined;
		if (typeof raw !== "string") return Key.ctrl("b");
		const key = raw.trim().toLowerCase();
		if (!key || key === "off") return undefined;
		return key as KeyId;
	};
	const ui: JobsUi = { viewing: undefined, viewerOpen: false, redraw: () => {} };
	// The widget is set once per session and redrawn in place: setting it again would move it below the widgets other
	// extensions added since, while running jobs belong at the top, next to what Pi is doing now
	let ticker: NodeJS.Timeout | undefined;
	let sessionCtx: ExtensionContext | undefined;
	const listeners = new Set<() => void>();
	const notifyJobs = () => {
		for (const listener of listeners) listener();
	};
	const showJobs = () => {
		// A running job's elapsed time and latest output change every second
		if (running().length > 0)
			ticker ??= setInterval(() => {
				ui.redraw();
				notifyJobs();
			}, 1000);
		else {
			clearInterval(ticker);
			ticker = undefined;
		}
		ui.redraw();
		notifyJobs();
	};
	// Running bash commands that the move shortcut can push to the background now, by tool call id, once they have run for
	// HINT_AFTER_MS. Shared so pi-polish can show the hint under the command's row instead of in the jobs line.
	const hinted = new Map<string, () => void>();
	(globalThis as any)[Symbol.for("pi-background.movable")] = hinted;
	(globalThis as any)[Symbol.for("pi-background.moveKey")] = moveKey;
	let stopMoveKey = () => {};

	const find = (id: string): Job => {
		const job = jobs.get(id);
		if (!job) throw new Error(`No background job ${id}; known: ${[...jobs.keys()].join(", ") || "none"}`);
		return job;
	};

	pi.registerMessageRenderer("background-job", (message, { expanded }, theme) => {
		const d = (message.details ?? {}) as { headline?: string; last?: string; error?: boolean };
		const title = `Background ${d.headline ?? ""}`;
		const head = d.error ? theme.fg("error", "● ") + theme.fg("toolTitle", title) : `  ${theme.fg("dim", title)}`;
		return branch(theme, expanded ? String(message.content) : (d.last ?? ""), head);
	});

	// Starts tracking a job: its output goes to a log and the jobs line, and Pi is told when run's promise settles.
	// A bash command that moves to the background brings its start time and the output it printed before.
	const startJob = (
		command: string,
		pattern: RegExp | undefined,
		controller: AbortController,
		run: (onData: (d: Buffer) => void) => Promise<{ exitCode: number | null }>,
		earlier?: { started: number; output: Buffer; lastOutput?: number },
	) => {
		const id = `job${next++}`;
		// rotom: a private, freshly created log (see log-file.ts); throws before any job state exists
		const { path: log, fd } = openJobLog(id);
		const out = createWriteStream(log, { fd });
		const job: Job = { id, command, log, started: earlier?.started ?? Date.now(), controller, status: "running", group: turn, watched: Boolean(pattern) };
		jobs.set(id, job);

		const watch = pattern ? watcher(job, pattern) : undefined;
		const onData = (d: Buffer) => {
			out.write(d);
			watch?.(d);
			job.lastOutput = Date.now();
			const last = d.toString("utf8").split("\n").map(cleanLine).filter((line) => line.trim()).at(-1)?.trim();
			if (last) job.lastLine = last;
		};
		if (earlier?.output.length) {
			onData(earlier.output);
			job.lastOutput = earlier.lastOutput;
		}

		run(onData)
			.then(({ exitCode }) => {
				job.status = "exited";
				job.exitCode = exitCode;
			})
			.catch((err: Error) => {
				job.status = controller.signal.aborted ? "killed" : "failed";
				out.write(`\n[job] ${err.message}\n`);
			})
			.finally(() => {
				job.ended = Date.now();
				showJobs();
				ending++;
				out.end(() => {
					ending--;
					// A kill from session shutdown has no session left to notify
					if (job.status === "killed" && !jobs.has(id)) return;
					report(job, `Background job finished: ${summary(job)}\nLast lines:\n${tail(log, TAIL_LINES)}`, {
						headline: `${id} ${job.status === "exited" ? `exited ${job.exitCode}` : job.status} · ${elapsed(job)}`,
						last: tail(log, 1),
						error: job.status !== "exited" || job.exitCode !== 0,
						job: jobDetails(job),
					});
				});
			});

		showJobs();
		return job;
	};

	// Pi's bash, except that a command still running after AUTO_BACKGROUND_SECS becomes a background job
	// instead of blocking the turn until it ends or times out. The command keeps running in the same
	// process; its output so far goes to the job's log, and Pi gets the usual message when it exits.
	const handoff = (local: BashOperations, toolCallId: string): BashOperations => ({
		exec(command, cwd, options) {
			// Pi's own check, which its exec would otherwise have made
			if (options.timeout !== undefined && !(Number.isFinite(options.timeout) && options.timeout > 0)) {
				return Promise.reject(new Error("Invalid timeout: must be a finite number of seconds"));
			}
			const started = Date.now();
			// Its own signal, so a job outlives the turn; until then the turn's abort is passed on
			const controller = new AbortController();
			const forward = () => controller.abort();
			if (options.signal?.aborted) controller.abort();
			options.signal?.addEventListener("abort", forward, { once: true });
			// The output so far goes to the job's log; only its last TAIL_BYTES are kept, like the log tails
			let earlier = Buffer.alloc(0);
			let lastOutput: number | undefined;
			let sink = (d: Buffer) => {
				earlier = Buffer.concat([earlier, d]).subarray(-TAIL_BYTES);
				lastOutput = Date.now();
				options.onData(d);
			};
			const env = { ...(options.env ?? process.env), PYTHONUNBUFFERED: "1" };
			// A timeout moves the command to the background sooner rather than stopping it, so its work isn't lost
			const after = Math.min(options.timeout ?? AUTO_BACKGROUND_SECS, AUTO_BACKGROUND_SECS);
			const running = local.exec(command, cwd, { onData: (d) => sink(d), signal: controller.signal, env });
			return new Promise((resolve, reject) => {
				let timer: NodeJS.Timeout | undefined;
				let hint: NodeJS.Timeout | undefined;
				const settle = () => {
					clearTimeout(timer);
					clearTimeout(hint);
					options.signal?.removeEventListener("abort", forward);
					if (hinted.delete(toolCallId)) ui.redraw();
				};
				const move = () => {
					const output = earlier;
					let job: Job;
					try {
						job = startJob(command, undefined, controller, (onData) => {
							sink = onData;
							return running;
						}, { started, output, lastOutput });
					} catch {
						// rotom: without a private log the job can't be tracked, so the command stays in the foreground
						// exactly as Pi's own bash would run it; session_start already reported an unusable log directory
						clearTimeout(timer);
						clearTimeout(hint);
						if (hinted.delete(toolCallId)) ui.redraw();
						return;
					}
					settle();
					reject(new MovedToBackground(job, output.toString("utf8")));
				};
				timer = setTimeout(move, after * 1000);
				hint = setTimeout(() => {
					if (!moveKey()) return;
					hinted.set(toolCallId, move);
					ui.redraw();
				}, HINT_AFTER_MS);
				running.then(resolve, reject).finally(settle);
			});
		},
	});
	// Only Pi's own bash is wrapped; one that another extension replaced, such as a sandbox's, is left alone. By
	// session_start every extension has registered its tools, whichever order they loaded in.
	let wrapped = false;
	// job_start then runs its jobs through that bash, so they stay inside such a sandbox
	let foreignBash = false;
	pi.on("session_start", async (_event, ctx) => {
		if (wrapped) return;
		// rotom: commands only move to the background when their output can be kept privately
		try {
			jobLogDirectory();
		} catch (error) {
			const warning = `Background jobs are unavailable, bash keeps running in the foreground: ${(error as Error).message}`;
			if (ctx.hasUI) ctx.ui.notify(warning, "warning");
			else process.emitWarning(warning, { code: "ROTOM_BACKGROUND_LOG" });
			return;
		}
		foreignBash = !pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo.path.startsWith("builtin:");
		if (foreignBash) return;
		wrapped = true;
		const pisBash = createBashToolDefinition(process.cwd());
		pi.registerTool({
			...pisBash,
			promptGuidelines: [
				...(pisBash.promptGuidelines ?? []),
				`A bash command still running after ${AUTO_BACKGROUND_SECS}s (or its shorter timeout) moves to the background on its own, as if started with job_start, returning its job id without stopping it. Prefer job_start upfront for long commands.`,
			],
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				// Built per call from the same settings Pi builds its own bash from
				const { shellPath, shellCommandPrefix } = pi.getSettings();
				const bash = createBashToolDefinition(ctx.cwd, { commandPrefix: shellCommandPrefix, operations: handoff(createLocalBashOperations({ shellPath }), toolCallId) });
				try {
					return await bash.execute(toolCallId, params, signal, onUpdate, ctx);
				} catch (err) {
					if (!(err instanceof MovedToBackground)) throw err;
					const { id, log, started } = err.job;
					const job = jobs.get(id);
					const soFar = err.output.trimEnd().split("\n").slice(-TAIL_LINES).join("\n") || "(no output)";
					const text = `Still running after ${duration(Date.now() - started)}, so it moved to the background as ${id}. You will be notified when it exits; check it with job_status, or stop it with job_stop if it shouldn't take this long.\nOutput so far:\n${soFar}\nlog: ${log}`;
					const details: BackgroundJobToolDetails = { id, log, job: job ? jobDetails(job) : { id, state: "running", elapsed: duration(Date.now() - started) } };
					// Pi's bash details type has no background handoff fields; hosts read them from the stored tool result.
					return { content: [{ type: "text", text }], details } as unknown as Awaited<ReturnType<typeof pisBash.execute>>;
				}
			},
		});
	});


	registerJobTools(pi, { jobs, find, startJob, foreignBash: () => foreignBash });
	const showJob = registerJobViewer(pi, jobs, running, ui);
	// Task list reads this to nest a running job under the step that names it, and nudges this row when it claims one.
	(globalThis as Record<symbol, unknown>)[Symbol.for("pi-background.running")] = {
		list: () => running().map((job) => jobParts(job, jobsLine() === "compact" ? "compact" : "full")),
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		open(id: string) {
			if (sessionCtx) void showJob(id, sessionCtx);
		},
		nudge() {
			ui.redraw();
		},
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionCtx = ctx;
		if (ctx.mode === "tui") {
			ctx.ui.setWidget("background-jobs", (tui, theme) => {
				ui.redraw = () => tui.requestRender();
				return jobsWidget({ ui, running, jobsLine, moveKey, hinted, showJob }, theme, ctx);
			});
			stopMoveKey();
			stopMoveKey = ctx.ui.onTerminalInput((data) => {
				const key = moveKey();
				if (!key || hinted.size === 0 || !matchesKey(data, key)) return undefined;
				for (const move of [...hinted.values()]) move();
				return { consume: true };
			});
		}
		// After /reload or a resume, carry on after the ids already in the conversation so "job3" keeps meaning one job
		for (const entry of ctx.sessionManager.getBranch()) {
			const msg = entry.type === "message" ? (entry.message as any) : undefined;
			const n = Number(/^job(\d+)$/.exec(msg?.role === "toolResult" && msg.toolName === "job_start" ? String(msg.details?.id) : "")?.[1]);
			if (n >= next) next = n + 1;
		}
	});

	// pi -p and --mode json exit as soon as the agent settles, and session_shutdown stops the jobs with it, so wait for
	// them here instead: a queued wake makes Pi continue and read the result. RPC waits too when its caller asked for it
	// with PI_BACKGROUND_SETTLE_WAIT=1; the TUI never waits, someone is chatting there
	// Jobs started with wake_on, such as a dev server, may never end, so they never hold the exit
	pi.on("agent_before_settle", async (_event, ctx) => {
		if (ctx.mode !== "print" && ctx.mode !== "json" && !(ctx.mode === "rpc" && process.env.PI_BACKGROUND_SETTLE_WAIT === "1")) return;
		const seen = triggerWakes;
		const until = Date.now() + exitWaitMs();
		while ((running().some((job) => !job.watched) || ending > 0) && triggerWakes === seen && Date.now() < until) {
			await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
		}
	});

	pi.on("session_shutdown", async () => {
		clearInterval(ticker);
		listeners.clear();
		sessionCtx = undefined;
		for (const timer of holds.values()) clearTimeout(timer);
		holds.clear();
		for (const job of jobs.values()) {
			if (job.status === "running") job.controller.abort();
		}
		jobs.clear();
	});
}
