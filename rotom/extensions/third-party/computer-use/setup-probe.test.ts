import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { isReadinessLine, probeCuaDriverPermissions } from "./setup.ts";

test("readiness line must end with the exact socket and not look like an error", () => {
	const socket = "/tmp/rotom-probe.sock";
	assert.equal(isReadinessLine(`Cua Driver daemon listening on ${socket}\n`, socket), true);
	assert.equal(isReadinessLine(`not listening on ${socket}\n`, socket), false);
	assert.equal(isReadinessLine(`failed listening on ${socket}\n`, socket), false);
	assert.equal(isReadinessLine(`listening on ${socket}.other\n`, socket), false);
	assert.equal(isReadinessLine("error: listening on something\n", socket), false);
});

test("a probe that ignores SIGTERM is SIGKILLed before the probe settles", { skip: process.platform === "win32" }, async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "rotom-cua-probe-"));
	const binary = path.join(dir, "cua-driver");
	const pidFile = path.join(dir, "pid");
	writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const socket = process.argv[process.argv.indexOf("--socket") + 1];
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on("SIGTERM", () => {});
process.stderr.write("failed listening on " + socket + "\\n");
setInterval(() => {}, 1000);
`);
	chmodSync(binary, 0o700);
	const socket = path.join(dir, "probe.sock");
	try {
		await assert.rejects(
			() => probeCuaDriverPermissions(binary, socket, 1_200),
			/timed out|did not answer/,
		);
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.ok(pid > 0);
		assert.throws(() => process.kill(pid, 0), /ESRCH/, "no orphan daemon survives the probe");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
