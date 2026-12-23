import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TraceRecorder } from "../src/trace/recorder.ts";

function tempRoot(): string {
	return mkdtempSync(path.join(tmpdir(), "cu-lazy-trace-"));
}

test("trace session directory is not created until the first record", () => {
	const root = tempRoot();
	try {
		const recorder = TraceRecorder.create({ sessionId: "lazy/session", agentId: "session:lazy", root, enabled: true })!;
		const sessionDir = recorder.sessionDir;
		assert.equal(existsSync(sessionDir), false);
		assert.equal(existsSync(path.join(sessionDir, "shots")), false);

		recorder.record({ tool: "observe_ui", status: "ok", target: { app: "Finder" } });
		assert.equal(existsSync(sessionDir), true);
		assert.equal(statSync(sessionDir).mode & 0o777, 0o700);
		assert.equal(recorder.stats.writes, 1);
		recorder.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("closing an unused recorder leaves no trace directories behind", () => {
	const root = tempRoot();
	try {
		const recorder = TraceRecorder.create({ sessionId: "unused", agentId: "session:unused", root, enabled: true })!;
		recorder.close();
		assert.equal(existsSync(path.join(root, "sessions")), false);
		assert.equal(existsSync(path.join(root, "shots")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
