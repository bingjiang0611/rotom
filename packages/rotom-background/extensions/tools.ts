import { createLocalBashOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { shortCommand } from "./command.ts";
import { type Job, MAX_WAKES, summary, TAIL_LINES, tail, wakePattern } from "./jobs.ts";
import { note, row } from "./render.ts";
import { throughBash } from "./through-bash.ts";

export interface JobToolDeps {
	jobs: Map<string, Job>;
	find: (id: string) => Job;
	startJob: (
		command: string,
		pattern: RegExp | undefined,
		controller: AbortController,
		run: (onData: (d: Buffer) => void) => Promise<{ exitCode: number | null }>,
	) => Job;
	// Whether another extension replaced Pi's bash, so jobs must run through it
	foreignBash: () => boolean;
}

export function registerJobTools(pi: ExtensionAPI, { jobs, find, startJob, foreignBash }: JobToolDeps) {
	pi.registerTool({
		name: "job_start",
		label: "Background",
		description:
			"Start a shell command in the background and return immediately with a job id. Output goes to a log file. " +
			"When the command exits you automatically receive a message with its exit code and the last log lines, so do not poll or sleep waiting for it.",
		promptSnippet: "Run long shell commands (downloads, builds, long test suites) in the background",
		promptGuidelines: [
			"Use job_start instead of bash for any command that may take longer than about 30 seconds, in particular: downloading large files, datasets, dumps or model weights; " +
				"installing heavy packages (torch, tensorflow, CUDA libraries, transformers, large requirement sets) or creating environments with them; cloning large repositories; " +
				"builds, compiles and docker builds; full test suites of non-trivial projects; training, evaluation, benchmark and data-processing scripts; and anything that sleeps, waits or polls.",
			"Run quick checks, short scripts and test files that likely finish within a minute with bash, even when you're not sure: their result is needed now, and each job_start job reports back as a separate message.",
			"After job_start, continue with independent work or end your turn; a message with the exit code and log tail arrives automatically when the job exits, so never sleep, poll or tail the log to wait for it.",
			"Keep using bash for quick commands whose output you need right away, such as git, ls, cat, grep, find, file inspection and short checks.",
			"Pass wake_on only when you must act before a job_start job ends, such as a server becoming ready to test against, or when the user asked to follow its progress. Make it a pattern for that one event, which matches once, not a line the job prints for every item, file, epoch or step. To report a job's result, leave wake_on out: the exit message already brings the exit code and last lines.",
			"Don't redirect a job_start command's output to a file (> file, 2>&1, nohup): job_start already saves all of it to the job's log, and redirecting hides the job's progress from the user and from wake_on. If the output should be kept, tell the user where the job's log is.",
			"job_start starts only after the other tool calls in the same reply have finished, so editing a file and starting a job that uses it in one reply is safe.",
			"Use job_status to check progress of a job_start job and job_stop to stop one.",
			"Unless the user explicitly asks for that bash command, never wait, poll or sleep in bash (while/until loops with sleep, watch, repeated status checks), not even as part of a larger command; start the wait with job_start and pass wake_on to be woken when the awaited output appears.",
			"Unless the user explicitly asks otherwise, start long-running processes (training or evaluation runs, servers, watchers) with job_start, not with & or nohup in bash followed by sleep.",
		],
		// Runs after the edits in the same reply, so the job starts from the code pi just wrote
		executionMode: "sequential",
		renderShell: "self",
		renderCall: (args: any, theme, context) => {
			const command = String(args?.command ?? "");
			// Collapsed, without leading settings such as PYTHONPATH=/some/src, like the jobs line; ctrl+o shows them
			const short = shortCommand(command, args?.cwd ?? process.cwd()).replace(/^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/, "");
			return row(theme, `Background $ ${short}`, context, `Background $ ${command.trim()}`);
		},
		renderResult: (result, { expanded }, theme) => note(theme, result, expanded),
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to run" }),
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to the session cwd)" })),
			wake_on: Type.Optional(
				Type.String({
					description: `Regex; also wake you while the job runs whenever an output line matches, e.g. 'listening on|ready'. Matches within a second are batched; at most ${MAX_WAKES} wake-ups per job.`,
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const pattern = params.wake_on ? wakePattern(params.wake_on) : undefined;
			const controller = new AbortController();
			// The same shell and command prefix as Pi's own bash, from settings.json; without shellPath, Windows can pick WSL's bash
			const { shellPath, shellCommandPrefix } = pi.getSettings();
			const ops = createLocalBashOperations({ shellPath });
			// Output goes to a pipe, where Python would buffer prints until it exits; unbuffered, the latest line and wake_on stay live
			const command = `export PYTHONUNBUFFERED=1; ${params.command}`;
			const { id, log } = startJob(params.command, pattern, controller, (onData) =>
				foreignBash()
					? throughBash(ctx, params.cwd ? `cd '${params.cwd.replace(/'/g, `'\\''`)}' && ${command}` : command, controller.signal, onData)
					: ops.exec(shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command, params.cwd ?? ctx.cwd, { onData, signal: controller.signal }),
			);
			return { content: [{ type: "text", text: `Started ${id}; log: ${log}. You will be notified when it exits.` }], details: { id, log } };
		},
	});

	pi.registerTool({
		name: "job_status",
		label: "Background status",
		description: "List background jobs, or show one job's state and the tail of its log.",
		renderShell: "self",
		renderCall: (args: any, theme, context) => row(theme, `Background status ${args?.id ?? "(all)"}`, context),
		renderResult: (result, { expanded }, theme) => note(theme, result, expanded),
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Job id such as job1; omit to list all jobs" })),
			lines: Type.Optional(Type.Number({ description: `Log lines to show (default ${TAIL_LINES})` })),
		}),
		async execute(_toolCallId, params) {
			if (!params.id) {
				const text = [...jobs.values()].map(summary).join("\n") || "No background jobs.";
				return { content: [{ type: "text", text }], details: {} };
			}
			const job = find(params.id);
			return { content: [{ type: "text", text: `${summary(job)}\n${tail(job.log, params.lines ?? TAIL_LINES)}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "job_stop",
		label: "Background kill",
		description: "Stop a running background job and its child processes.",
		renderShell: "self",
		renderCall: (args: any, theme, context) => row(theme, `Background kill ${args?.id ?? ""}`, context),
		renderResult: (result, { expanded }, theme) => note(theme, result, expanded),
		parameters: Type.Object({ id: Type.String({ description: "Job id such as job1" }) }),
		async execute(_toolCallId, params) {
			const job = find(params.id);
			if (job.status !== "running") return { content: [{ type: "text", text: `${job.id} already ${job.status}` }], details: {} };
			job.controller.abort();
			return { content: [{ type: "text", text: `Stopping ${job.id}` }], details: {} };
		},
	});
}
