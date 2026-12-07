import { constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * rotom: job logs hold raw command output, which can include secrets, so they get the
 * same treatment as rotom's other local state. Upstream wrote them to a shared
 * `<tmp>/pi-bg` with default permissions: on Linux every local user could read them,
 * and another user could pre-create that directory or plant a symlink in it.
 *
 * Each user gets one private directory (0700, owned by them, not a symlink) and each
 * log is created fresh (O_EXCL, O_NOFOLLOW, 0600). Anything else is refused, never
 * repaired: a directory with the wrong owner or mode is not ours to chmod.
 */
export function jobLogDirectory(root = tmpdir()): string {
	const uid = process.getuid?.();
	const dir = join(root, uid === undefined ? "pi-background" : `pi-background-${uid}`);
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const stat = lstatSync(dir);
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Background job log directory is not a plain directory: ${dir}`);
	if (uid !== undefined && stat.uid !== uid) throw new Error(`Background job log directory belongs to another user: ${dir}`);
	if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new Error(`Background job log directory is accessible to other users: ${dir}`);
	return dir;
}

/** Creates a new private log for one job and returns its path and open descriptor. */
export function openJobLog(id: string, root?: string): { path: string; fd: number } {
	const dir = jobLogDirectory(root);
	// The pid keeps one Pi's logs together; the random part keeps a reused pid from colliding with an old log.
	const path = join(dir, `${process.pid}-${id}-${randomBytes(4).toString("hex")}.log`);
	const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
	return { path, fd: openSync(path, flags, 0o600) };
}
