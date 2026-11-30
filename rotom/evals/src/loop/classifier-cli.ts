/**
 * The classifier's one real model call: the product itself in single-shot print mode, so the
 * Qoder provider its extension registers is the one used, with no tools, no session and no trace.
 * A spawned product reads credentials from the user's agent directory as any session does.
 */
import { spawn } from "node:child_process";
import { CLASSIFIER_MODEL, type Complete } from "./classifier.ts";

export function launcherArgs(system: string, input: string): string[] {
	return ["--print", "--no-session", "--no-tools", "--no-skills", "--no-context-files", "--system-prompt", system, "--provider", CLASSIFIER_MODEL.provider, "--model", CLASSIFIER_MODEL.model, input];
}

export function launcherComplete(launcher: string, timeoutMs = 120_000): Complete {
	return (system, input) =>
		new Promise((resolve, reject) => {
			const child = spawn(launcher, launcherArgs(system, input), { env: { ...process.env, ROTOM_OBSERVABILITY: "0" }, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			child.stdout.on("data", (chunk: Buffer) => {
				out += chunk.toString("utf8");
			});
			const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				code === 0 ? resolve(out) : reject(new Error(`classifier call exited ${code}`));
			});
		});
}
