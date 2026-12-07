import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { jobLogDirectory, openJobLog } from "../extensions/log-file.ts";

const posix = process.platform !== "win32";

function root(t: any): string {
	const dir = mkdtempSync(join(tmpdir(), "rotom-background-log-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("each job log is a new 0600 file in the user's 0700 directory", { skip: !posix }, (t) => {
	const base = root(t);
	const first = openJobLog("job1", base);
	const second = openJobLog("job1", base);
	t.after(() => {
		closeSync(first.fd);
		closeSync(second.fd);
	});
	assert.notEqual(first.path, second.path, "a reused job id must never reopen an existing log");
	assert.equal(dirname(first.path), join(base, `pi-background-${process.getuid!()}`));
	assert.equal(statSync(dirname(first.path)).mode & 0o777, 0o700);
	assert.equal(statSync(first.path).mode & 0o777, 0o600);
	writeSync(first.fd, "output");
	assert.equal(statSync(first.path).size, 6);
});

test("a symlink in place of the log directory is refused, not followed", { skip: !posix }, (t) => {
	const base = root(t);
	const elsewhere = join(base, "elsewhere");
	mkdirSync(elsewhere, { mode: 0o700 });
	symlinkSync(elsewhere, join(base, `pi-background-${process.getuid!()}`));
	assert.throws(() => openJobLog("job1", base), /not a plain directory/u);
});

test("a log directory other users can open is refused rather than repaired", { skip: !posix }, (t) => {
	const base = root(t);
	const dir = join(base, `pi-background-${process.getuid!()}`);
	mkdirSync(dir, { mode: 0o700 });
	chmodSync(dir, 0o755);
	assert.throws(() => jobLogDirectory(base), /accessible to other users/u);
	assert.equal(statSync(dir).mode & 0o777, 0o755, "the directory is reported, never chmodded");
});
