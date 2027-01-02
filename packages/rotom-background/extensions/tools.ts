import { createLocalBashOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { shortCommand } from "./command.ts";
import { type Job, jobDetails, MAX_WAKES, summary, TAIL_LINES, tail, wakePattern } from "./jobs.ts";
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
			"Use job_start instead of bash for commands expected to take >30s (builds, full test suites, downloads, heavy installs, servers, or long runs); keep quick checks on bash.",
			"Pass wake_on only when you must act on a specific output line before exit (e.g., server ready); otherwise leave it out—an exit message with exit code and log tail arrives automatically.",
			"Never poll, sleep, or run wait loops in bash (including & or nohup followed by sleep) to wait for a job; continue other work or end your turn, and use job_status or job_stop to inspect or cancel.",
			"Output goes to a private job log automatically—do not redirect output (> file, 2>&1, nohup), which hides progress and breaks wake_on. job_start runs after sibling tool calls in the same reply.",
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
			const job = startJob(params.command, pattern, controller, (onData) =>
				foreignBash()
					? throughBash(ctx, params.cwd ? `cd '${params.cwd.replace(/'/g, `'\\''`)}' && ${command}` : command, controller.signal, onData)
					: ops.exec(shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command, params.cwd ?? ctx.cwd, { onData, signal: controller.signal }),
			);
			return { content: [{ type: "text", text: `Started ${job.id}; log: ${job.log}. You will be notified when it exits.` }], details: { id: job.id, log: job.log, job: jobDetails(job) } };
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
