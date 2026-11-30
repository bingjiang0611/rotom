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
 * had to be discarded as unjudgeable. With the host repository closed, runs on 2026-11-30 still
 * read its parent workspace, sibling worktrees and configuration under the user's home, so the
 * whole home directory and the host's parent are unreadable too; only the run directory and the
 * Node binary the shell uses are opened back up. Opening the whole Node prefix let a replay read
 * globally installed packages, the product among them, so only the binary itself is reopened.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { userInfo } from "node:os";
import { GUARD_MARKER, decideFileAccess, resolveReal } from "./replay-guard.mjs";

export { GUARD_MARKER, decideFileAccess, resolveReal };

/** Where the guard lives at run time: the same module the tests exercise. */
const GUARD_MODULE = resolve(import.meta.dirname, "replay-guard.mjs");

/**
 * The sandbox profile: no network, writes only where the run may write, and no reads of the host
 * repository outside its object store. Rules later in the profile win, so the object-store allow
 * follows the host deny.
 */
export function sandboxProfile(base: string, privateRoots: readonly string[] = [], scratch?: string, hostRepo?: string, outside: { unreadable?: readonly string[]; readable?: readonly string[]; readableFiles?: readonly string[] } = {}): string {
	const root = resolveReal(base);
	const host = hostRepo ? resolveReal(hostRepo) : undefined;
	const unreadable = (outside.unreadable ?? []).filter((path) => existsSync(path)).map(resolveReal);
	const reopened = [...(outside.readable ?? []).filter((path) => existsSync(path)).map(resolveReal), ...(host ? [join(host, ".git", "objects")] : [])];
	const reopenedFiles = (outside.readableFiles ?? []).filter((path) => existsSync(path)).map(resolveReal);
	const closed = [...unreadable, ...(host ? [host] : [])];
	// Resolving a path stats and may list every directory above it, so each ancestor of a reopened
	// path is readable as a node (its own entry list), never as a subtree.
	const ancestors = [...new Set([...reopened, ...reopenedFiles].flatMap((path) => {
		const chain: string[] = [];
		for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) chain.push(dir);
		return chain;
	}))].filter((dir) => closed.some((path) => dir === path || dir.startsWith(`${path}/`)));
	// Nothing outside the run is writable. TMPDIR points inside it, so a tool's temp files are covered.
	const writable = [root, ...(scratch ? [resolveReal(scratch)] : []), "/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd", "/dev/tty"].filter((path) => path === root || existsSync(path));
	return [
		"(version 1)",
		"(allow default)",
		...(closed.length > 0
			? [
					"; Closed: the user's home, the host's parent workspace and the host checkout. Contents are",
					"; unreadable; metadata stays readable so paths through them still resolve.",
					...closed.map((path) => `(deny file-read* (subpath ${JSON.stringify(path)}))`),
					...closed.map((path) => `(allow file-read-metadata (subpath ${JSON.stringify(path)}))`),
					"; Reopened: the run, the shell's Node, and the object store the shared clone borrows.",
					...reopened.map((path) => `(allow file-read* (subpath ${JSON.stringify(path)}))`),
					...reopenedFiles.map((path) => `(allow file-read* (literal ${JSON.stringify(path)}))`),
					...ancestors.map((path) => `(allow file-read* (literal ${JSON.stringify(path)}))`),
					"; git through xcrun reads its lookup cache in the Darwin temp dir, which a closed parent may cover.",
					'(allow file-read* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))',
				]
			: []),
		// Last, so no allow above can reopen a credential directory.
		...privateRoots.map((path) => `(deny file-read* (subpath ${JSON.stringify(resolveReal(path))}))`),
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
/**
 * Directories a replay's shell may not read beyond the host repository: the user's home and the
 * host's parent workspace, where sibling checkouts live. A parent too close to the root is left
 * alone, since denying it would take the system with it.
 */
export function outsideRoots(options: { base: string; hostRepo?: string; userHome: string; node: string }): { unreadable: string[]; readable: string[]; readableFiles: string[] } {
	const unreadable = [options.userHome];
	if (options.hostRepo) {
		const parent = dirname(resolveReal(options.hostRepo));
		if (parent.split("/").filter(Boolean).length >= 2) unreadable.push(parent);
	}
	// Only the Node binary, which a version manager installs under the home; its prefix also holds
	// global packages, and those are the user's, not the replay's.
	return { unreadable, readable: [options.base], readableFiles: [resolveReal(options.node)] };
}

export async function installReplaySandbox(options: { base: string; home: string; agent: string; workspace: string; agentSource?: string; hostRepo?: string; userHome?: string }): Promise<{ env: Record<string, string> }> {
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
	const outside = options.hostRepo ? outsideRoots({ base: options.base, hostRepo: options.hostRepo, userHome: options.userHome ?? userInfo().homedir, node: process.execPath }) : {};
	await writeFile(profilePath, sandboxProfile(options.workspace, [options.agent, ...(options.agentSource ? [options.agentSource] : [])], tmp, options.hostRepo, outside), { mode: 0o600 });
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
