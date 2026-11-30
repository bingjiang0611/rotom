/**
 * The replay sandbox: a replay has to be able to read the incident's code without being able to
 * touch the machine it runs on. Two layers do that.
 *
 * File tools are checked by a generated extension that imports `replay-guard.mjs`: every absolute
 * path a `read`, `edit`, `write`, `grep`, `find` or `ls` call names is resolved through its real
 * path, so a symlink inside the copy cannot smuggle the host in, and anything outside the run
 * directory is refused with a marker the transcript records.
 *
 * Shell commands run under `sandbox-exec`, which denies writes outside the run directory and denies
 * the network. The product's own model requests leave from the product process, not from this
 * sandbox, so denying network access to tool children does not cut the run off.
 *
 * The host repository the copy came from is also unreadable from the shell, except for its object
 * store, which the shared clone reads its history through. Without that, a restored history full
 * of `cd <host repo>` led every replay on 2026-11-29 to read the real checkout, and each such run
 * had to be discarded as unjudgeable.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { GUARD_MARKER, decideFileAccess, resolveReal } from "./replay-guard.mjs";

export { GUARD_MARKER, decideFileAccess, resolveReal };

/** Where the guard lives at run time: the same module the tests exercise. */
const GUARD_MODULE = resolve(import.meta.dirname, "replay-guard.mjs");

/**
 * The sandbox profile: no network, writes only where the run may write, and no reads of the host
 * repository outside its object store. Rules later in the profile win, so the object-store allow
 * follows the host deny.
 */
export function sandboxProfile(base: string, privateRoots: readonly string[] = [], scratch?: string, hostRepo?: string): string {
	const root = resolveReal(base);
	const host = hostRepo ? resolveReal(hostRepo) : undefined;
	// Nothing outside the run is writable. TMPDIR points inside it, so a tool's temp files are covered.
	const writable = [root, ...(scratch ? [resolveReal(scratch)] : []), "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd", "/dev/tty"].filter((path) => path === root || existsSync(path));
	return [
		"(version 1)",
		"(allow default)",
		...privateRoots.map((path) => `(deny file-read* (subpath ${JSON.stringify(resolveReal(path))}))`),
		...(host
			? [
					"; The host checkout is unreadable; only its object store, which the shared clone borrows, stays readable.",
					`(deny file-read* (subpath ${JSON.stringify(host)}))`,
					`(allow file-read* (subpath ${JSON.stringify(join(host, ".git", "objects"))}))`,
				]
			: []),
		"; Tool children must not reach the network; the product's own requests leave outside this sandbox.",
		"(deny network*)",
		"(deny file-write*)",
		"(allow file-write*",
		...writable.map((path) => `  (subpath "${path}")`),
		"; git shells out through xcrun, which caches its tool lookup in the Darwin temp dir, not TMPDIR.",
		'  (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db")',
		")",
		"",
	].join("\n");
}

// Only connection settings, never blanket NODE_OPTIONS, credentials, or TLS verification overrides.
const NETWORK_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS"];
export function runtimeNetworkEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(NETWORK_ENV.filter(name => parent[name] !== undefined).map(name => [name, parent[name]]));
}

/** The shell Pi runs tool commands with: the same bash, behind the sandbox. */
export function sandboxShell(profilePath: string): string {
	return ["#!/bin/bash", `unset PI_CODING_AGENT_DIR ${NETWORK_ENV.join(" ")}; exec /usr/bin/sandbox-exec -f "${profilePath}" /bin/bash "$@"`, ""].join("\n");
}

/** The generated guard extension: inline roots, one imported decision. */
export function guardExtensionSource(roots: readonly string[]): string {
	return [
		`import { decideFileAccess } from ${JSON.stringify(GUARD_MODULE)};`,
		`const ROOTS = ${JSON.stringify(roots.map((root) => resolveReal(root)))};`,
		"",
		"export default function (pi) {",
		'\tpi.on("tool_call", async (event) => {',
		"\t\tconst reason = decideFileAccess(event.toolName, event.input ?? {}, ROOTS);",
		"\t\treturn reason ? { block: true, reason } : undefined;",
		"\t});",
		"}",
		"",
	].join("\n");
}

/**
 * Install both layers into one run directory. Returns the environment additions the product needs:
 * its settings point the shell tool at the wrapper, and its extensions directory holds the guard.
 */
export async function installReplaySandbox(options: { base: string; home: string; agent: string; workspace: string; agentSource?: string; hostRepo?: string }): Promise<{ env: Record<string, string> }> {
	if (options.hostRepo) {
		// Denying the host would also deny the run itself if the run lived inside it.
		const host = resolveReal(options.hostRepo);
		for (const path of [options.base, options.home, options.agent, options.workspace]) {
			const real = resolveReal(path);
			if (real === host || real.startsWith(`${host}/`)) throw new Error(`replay: the run directory ${path} lies inside the host repository, so the host cannot be made unreadable`);
		}
	}
	const profilePath = join(options.home, "sandbox.sbpl");
	const shellPath = join(options.home, "sandbox-shell");
	const tmp = join(options.base, "tmp");
	const extensions = join(options.agent, "extensions");
	await mkdir(tmp, { recursive: true, mode: 0o700 });
	await mkdir(extensions, { recursive: true, mode: 0o700 });
	await writeFile(profilePath, sandboxProfile(options.workspace, [options.agent, ...(options.agentSource ? [options.agentSource] : [])], tmp, options.hostRepo), { mode: 0o600 });
	await writeFile(shellPath, sandboxShell(profilePath), { mode: 0o700 });
	await writeFile(join(extensions, "replay-isolation.ts"), guardExtensionSource([options.workspace, tmp]), { mode: 0o600 });
	// `shellPath` is how Pi names the shell it spawns for the bash tool; without it, /bin/bash wins.
	await writeFile(join(options.agent, "settings.json"), `${JSON.stringify({ shellPath }, null, 2)}\n`, { mode: 0o600 });
	return { env: { TMPDIR: tmp } };
}

/**
 * The restored branch with the host repository's path replaced by the copy's. A replay resumes a
 * real session, whose commands name the host checkout by absolute path; left as is, the model
 * follows them there. Only whole path components are replaced, so a sibling such as
 * `<repo>-other` keeps its name, and the run still answers the same message.
 */
export function rebaseBranchPaths(lines: readonly string[], hostRepo: string, workspace: string): string[] {
	const roots = [...new Set([hostRepo, resolveReal(hostRepo)])].sort((left, right) => right.length - left.length);
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	const pattern = new RegExp(`(?:${roots.map(escape).join("|")})(?=[/"'\\s\`:;,)\\]\\\\]|$)`, "gu");
	return lines.map((line) => line.replace(pattern, workspace));
}
