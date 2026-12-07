import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

/** Runs a command through the registered bash tool, such as a sandbox's, which another extension can't reach directly. */
export async function throughBash(ctx: ExtensionToolContext, command: string, signal: AbortSignal, onData: (d: Buffer) => void): Promise<{ exitCode: number | null }> {
	let seen = "";
	let sent = 0;
	let full: string | undefined;
	const pass = (d: Buffer) => {
		sent += d.length;
		if (d.length) onData(d);
	};
	// Once output outgrows the tail an update holds, bash saves all of it to a file, which is read from where the updates left off
	const fromFile = () => {
		if (!full) return;
		let fd: number;
		try {
			fd = openSync(full, "r");
		} catch {
			// Not created yet; a later update or the read at the end gets it
			return;
		}
		try {
			const d = Buffer.alloc(Math.max(0, fstatSync(fd).size - sent));
			pass(d.subarray(0, readSync(fd, d, 0, d.length, sent)));
		} finally {
			closeSync(fd);
		}
	};
	const outcome = await ctx.executeTool("bash", { command }, {
		signal,
		onUpdate: (partial) => {
			full ??= (partial.details as any)?.fullOutputPath;
			if (full) return fromFile();
			// Each update holds the output so far, or only its tail from a bash without the file; what follows the previous one is new
			const text = partial.content.map((c: any) => c.text ?? "").join("");
			const anchor = seen.slice(-256);
			const found = text.lastIndexOf(anchor);
			const at = text.startsWith(seen) ? seen.length : found < 0 ? 0 : found + anchor.length;
			pass(Buffer.from(text.slice(at)));
			seen = text;
		},
	});
	// The file is complete only once bash has finished
	fromFile();
	if (signal.aborted) throw new Error("killed");
	const text = outcome.result.content.map((c: any) => c.text ?? "").join("");
	const code = (outcome.result.structuredContent as any)?.exit_code ?? /Command exited with code (\d+)$/.exec(text)?.[1];
	if (code !== undefined) return { exitCode: Number(code) };
	if (outcome.isError) throw new Error(text.trimEnd().split("\n").at(-1) || "bash failed");
	return { exitCode: 0 };
}

/** Thrown by the bash operations below when a command moves to the background, carrying the job and its output so far. */
export class MovedToBackground extends Error {
	// rotom: plain fields instead of parameter properties, so Node's type stripping can run the tests
	readonly job: { id: string; log: string; started: number };
	readonly output: string;
	constructor(job: { id: string; log: string; started: number }, output: string) {
		super(`moved to background as ${job.id}`);
		this.job = job;
		this.output = output;
	}
}
