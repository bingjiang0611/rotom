/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 */

import type { BashOperations } from "./tools/bash.ts";
import { createShellOutputSanitizer, OutputAccumulator } from "./tools/output-accumulator.ts";

// ============================================================================
// Types
// ============================================================================

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
}

export interface BashResult {
	/** Combined stdout + stderr output (sanitized, possibly truncated) */
	output: string;
	/** Process exit code (undefined if killed/cancelled) */
	exitCode: number | undefined;
	/** Whether the command was cancelled via signal */
	cancelled: boolean;
	/** Whether the output was truncated */
	truncated: boolean;
	/** Path to temp file containing full output (if output exceeded truncation threshold and the file could be saved) */
	fullOutputPath?: string;
	/** Why the full output could not be saved to a temp file (if output exceeded truncation threshold) */
	fullOutputError?: string;
}

// ============================================================================
// Implementation
// ============================================================================

/**
 * Execute a bash command using custom BashOperations.
 * Used for remote execution (SSH, containers, etc.).
 */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	// Output after the command ended (from processes it left running) is not part of its result.
	let acceptingOutput = true;
	const sanitize = createShellOutputSanitizer();
	const output = new OutputAccumulator({
		tempFilePrefix: "pi-bash",
		keepCRLF: false,
		transform(text, final) {
			const sanitized = sanitize(text, final);
			const delta = sanitized.replace(/\r/g, "");
			if (delta) options?.onChunk?.(delta);
			return sanitized;
		},
	});

	let exitCode: number | null = null;
	try {
		({ exitCode } = await operations.exec(command, cwd, {
			onData: (data) => {
				if (acceptingOutput) output.append(data);
			},
			signal: options?.signal,
		}));
	} catch (err) {
		// An aborted command still returns the output it produced so far
		if (!options?.signal?.aborted) {
			acceptingOutput = false;
			await output.closeTempFile();
			throw err;
		}
	}
	// The result is decided when the command ends: closing the file below takes time, and an abort or
	// output during it must not change the result.
	acceptingOutput = false;
	const cancelled = options?.signal?.aborted ?? false;

	output.finish();
	await output.closeTempFile();
	const { content, truncation, fullOutputFile, progressFolded } = output.snapshot(true);

	return {
		output: content,
		exitCode: cancelled ? undefined : (exitCode ?? undefined),
		cancelled,
		truncated: truncation.truncated || !!progressFolded,
		fullOutputPath: fullOutputFile?.kind === "saved" ? fullOutputFile.path : undefined,
		// The file opens on raw bytes, before ANSI codes and carriage returns are stripped, so it can fail
		// for output that turns out not to be truncated; nothing is missing then.
		...((truncation.truncated || progressFolded) && fullOutputFile?.kind === "failed"
			? { fullOutputError: fullOutputFile.error }
			: {}),
	};
}
