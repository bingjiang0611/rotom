import { type Static, Type } from "typebox";
import { getShellEnv } from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { type BashIdleNotice, startIdleWatch } from "./bash-idle-notice.ts";
import {
	type BashOperations,
	bashError,
	createLocalBashOperations,
	createLocalShellOperations,
	ShellTimeoutError,
} from "./bash-local-operations.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { BASH_UPDATE_THROTTLE_MS, createShellRenderers } from "./renderers/bash.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

export { type BashOperations, createLocalBashOperations, createLocalShellOperations };

/** Output limit of `structuredContent.output`, which programmatic callers such as codemode scripts receive. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const COMPACT_MAX_LINES = 80;
const COMPACT_MAX_BYTES = 8 * 1024;
/** Threshold (in seconds) above which model-visible shell output includes an elapsed-time note. */
const SLOW_COMMAND_ELAPSED_THRESHOLD_SECONDS = 5;

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
	compact: Type.Optional(
		Type.Boolean({
			description:
				"Return only the last 80 lines / 8KB, including for programmatic callers. Omitted output is saved in full to a local file. Use for noisy checks; read that file when the excerpt lacks required evidence. Default: false.",
		}),
	),
});

export const bashToolSystemPromptContribution = {
	snippet: "Execute bash commands (ls, grep, find, etc.)",
	guidelines: [
		"You can inspect PI_* environment variables for current model and session details.",
		"Use compact=true for noisy test/build checks. It is a bounded excerpt, not a semantic summary or proof of success; inspect the saved log for failures or missing evidence, without rerunning the command just to recover output.",
	],
} as const;

export type BashToolInput = Static<typeof bashSchema>;

/**
 * Result for programmatic callers such as codemode scripts. A non-zero exit code is an error result for the model, but scripts still resolve to this value.
 * By default `output` has a larger bound than the model-facing output. With compact=true both receive the same bounded excerpt.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	full_output_error: Type.Optional(
		Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" }),
	),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

export type BashToolOutput = Static<typeof bashOutputSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file, when it could not. */
	fullOutputError?: string;
	/** Set when the command ran and exited with a non-zero status. */
	code?: "nonzero_exit";
	exitCode?: number;
	/** Partial updates only. */
	idle?: BashIdleNotice;
}

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	if (exposeSessionEnvironment && ctx) {
		const model = ctx.model;
		env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) env.PI_SESSION_FILE = sessionFile;
		if (model) {
			env.PI_PROVIDER = model.provider;
			env.PI_MODEL = model.id;
		}
		if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current Pi session metadata as PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
	/** Seconds of silence before the UI lists running processes. 0 disables. Default: 60 */
	idleNoticeSeconds?: number;
}

export type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export interface ShellToolConfig {
	name: string;
	label: string;
	shellName: string;
	prompt: string;
	promptSnippet: string;
	promptGuidelines?: readonly string[];
	tempFilePrefix: string;
}

export function createShellToolDefinition(
	cwd: string,
	config: ShellToolConfig,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	return {
		name: config.name,
		label: config.label,
		description: `Execute a ${config.shellName} command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. compact=true lowers the limit to 80 lines / 8KB for both direct and programmatic callers. Optionally provide a timeout in seconds.`,
		promptSnippet: config.promptSnippet,
		promptGuidelines: exposeSessionEnvironment && config.promptGuidelines ? [...config.promptGuidelines] : undefined,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout, compact = false }: BashToolInput,
			signal?: AbortSignal,
			onUpdate?,
			ctx?: ExtensionContext,
		) {
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(
				resolvedCommand,
				ctx?.cwd || cwd,
				spawnHook,
				exposeSessionEnvironment,
				ctx,
			);
			const output = new OutputAccumulator({
				tempFilePrefix: config.tempFilePrefix,
				...(compact ? { maxLines: COMPACT_MAX_LINES, maxBytes: COMPACT_MAX_BYTES } : {}),
			});
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				const idle = idleWatch?.current();
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
						...(idle ? { idle } : {}),
					},
				});
			};

			const idleWatch = onUpdate
				? startIdleWatch(options?.idleNoticeSeconds, () => {
						updateDirty = true;
						emitOutputUpdate();
					})
				: undefined;

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				idleWatch?.outputArrived();
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				idleWatch?.stop();
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				// The file path is only final after closing: a write can still fail while the file flushes.
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(truncation.maxBytes)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			const startedAt = performance.now();

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
						onSpawn: (pid) => idleWatch?.setShellPid(pid),
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw bashError(appendStatus(text, "Command aborted"), "aborted");
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// Both facts matter: the command's real result, and that its background processes
							// were still writing output when the timeout hit (#11613).
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						throw bashError(appendStatus(text, status), "command_timeout");
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode === null) {
					throw bashError(appendStatus(outputText, "Command terminated without an exit code"), "no_exit_code");
				}
				const wallTimeSeconds = Math.round((performance.now() - startedAt) / 100) / 10;
				const fullOutput = compact
					? { content: snapshot.content, truncated: snapshot.truncation.truncated }
					: await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent: BashToolOutput = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "saved"
						? { full_output_path: snapshot.fullOutputFile.path }
						: {}),
					...(fullOutput.truncated && snapshot.fullOutputFile?.kind === "failed"
						? { full_output_error: snapshot.fullOutputFile.error }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: wallTimeSeconds,
				};
				const appendElapsed = (text: string) =>
					wallTimeSeconds >= SLOW_COMMAND_ELAPSED_THRESHOLD_SECONDS
						? appendStatus(text, `[elapsed: ${wallTimeSeconds.toFixed(1)}s]`)
						: text;
				if (exitCode !== 0) {
					return {
						content: [
							{
								type: "text",
								text: appendElapsed(appendStatus(outputText, `Command exited with code ${exitCode}`)),
							},
						],
						details: { ...details, code: "nonzero_exit", exitCode },
						structuredContent,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: appendElapsed(outputText) }], details, structuredContent };
			} finally {
				idleWatch?.stop();
				clearUpdateTimer();
			}
		},
		...createShellRenderers(config.prompt),
	};
}

/** Where a snapshot's full output went: its file, or why it could not be saved. */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

const bashToolConfig: ShellToolConfig = {
	name: "bash",
	label: "bash",
	shellName: "bash",
	prompt: "$",
	promptSnippet: bashToolSystemPromptContribution.snippet,
	promptGuidelines: bashToolSystemPromptContribution.guidelines,
	tempFilePrefix: "pi-bash",
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	return createShellToolDefinition(cwd, bashToolConfig, options);
}

export function createBashTool(cwd: string, options?: BashToolOptions): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd, options);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
