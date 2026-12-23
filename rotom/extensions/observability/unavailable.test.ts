import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OBSERVABILITY_UNAVAILABLE_ENTRY, OBSERVABILITY_UNAVAILABLE_SCHEMA } from "./trace-schema.ts";
import { extensionHarness } from "./trace-test-fixtures.ts";

async function withEnvironment(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const key of Object.keys(values)) {
		previous.set(key, process.env[key]);
		if (values[key] === undefined) delete process.env[key];
		else process.env[key] = values[key];
	}
	try {
		await run();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

test("disabled observability records a path-free unavailable marker", async () => {
	await withEnvironment({ ROTOM_OBSERVABILITY: "0" }, async () => {
		const harness = extensionHarness();
		const ctx: any = {
			mode: "print",
			model: undefined,
			thinkingLevel: "off",
			sessionManager: { getSessionFile: () => "/private/secret/session.jsonl", getSessionId: () => "disabled-session" },
			ui: { notify() {} },
		};
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.entries.length, 1);
		const [entry] = harness.entries;
		assert.equal(entry.customType, OBSERVABILITY_UNAVAILABLE_ENTRY);
		assert.deepEqual(Object.keys(entry.data as object).sort(), ["reason", "schema", "timestamp"]);
		assert.equal((entry.data as any).schema, OBSERVABILITY_UNAVAILABLE_SCHEMA);
		assert.equal((entry.data as any).reason, "disabled-by-ROTOM_OBSERVABILITY");
		assert.equal(Number.isNaN(Date.parse((entry.data as any).timestamp)), false);
		const serialized = JSON.stringify(entry.data);
		assert.equal(serialized.includes("/private/secret"), false, "marker must not carry paths");
	});
});

test("ephemeral sessions mark the ephemeral reason without creating files", async () => {
	await withEnvironment({ ROTOM_OBSERVABILITY: undefined }, async () => {
		const harness = extensionHarness();
		const ctx: any = {
			mode: "print",
			model: undefined,
			thinkingLevel: "off",
			sessionManager: { getSessionFile: () => undefined, getSessionId: () => "ephemeral-session" },
			ui: { notify() {} },
		};
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.entries.length, 1);
		assert.equal((harness.entries[0]!.data as any).schema, OBSERVABILITY_UNAVAILABLE_SCHEMA);
		assert.equal((harness.entries[0]!.data as any).reason, "ephemeral-session");
	});
});

test("a trace writer open error records an unavailable marker without leaking the error or path", async (t) => {
	await withEnvironment({ ROTOM_OBSERVABILITY: undefined }, async () => {
		const root = mkdtempSync(join(tmpdir(), "rotom-observability-unavailable-open-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const blocker = join(root, "not-a-directory");
		writeFileSync(blocker, "block");
		const harness = extensionHarness();
		const ctx: any = {
			mode: "print",
			model: undefined,
			thinkingLevel: "off",
			sessionManager: { getSessionFile: () => join(blocker, "session.jsonl"), getSessionId: () => "open-error" },
			ui: { notify() {} },
		};
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.entries.length, 1);
		const data = harness.entries[0]!.data as any;
		assert.equal(harness.entries[0]!.customType, OBSERVABILITY_UNAVAILABLE_ENTRY);
		assert.equal(data.schema, OBSERVABILITY_UNAVAILABLE_SCHEMA);
		assert.equal(data.reason, "trace-writer-open-failed");
		assert.equal(JSON.stringify(data).includes(blocker), false);
		// The session keeps running and /trace still reports the writer's unhealthy state.
		await harness.emit("agent_start", { type: "agent_start" }, ctx);
		const notices: string[] = [];
		ctx.ui.notify = (message: string) => notices.push(message);
		await harness.commands.get("trace").handler("", ctx);
		assert.match(notices.at(-1) ?? "", /healthy=false/u);
	});
});

test("a healthy trace initialization emits no unavailable marker", async (t) => {
	await withEnvironment({ ROTOM_OBSERVABILITY: undefined }, async () => {
		const root = mkdtempSync(join(tmpdir(), "rotom-observability-unavailable-ok-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const sessionFile = join(root, "session.jsonl");
		writeFileSync(sessionFile, "{}\n", { mode: 0o600 });
		const harness = extensionHarness();
		const ctx: any = {
			mode: "print",
			model: undefined,
			thinkingLevel: "off",
			sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "healthy-session" },
			ui: { notify() {} },
		};
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.entries.length, 0);
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	});
});

test("a failing appendEntry never breaks observability initialization", async () => {
	await withEnvironment({ ROTOM_OBSERVABILITY: "0" }, async () => {
		const harness = extensionHarness({
			appendEntry() { throw new Error("session is read-only"); },
		});
		const ctx: any = {
			mode: "print",
			model: undefined,
			thinkingLevel: "off",
			sessionManager: { getSessionFile: () => undefined, getSessionId: () => "throwing" },
			ui: { notify() {} },
		};
		await assert.doesNotReject(harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx));
	});
});
