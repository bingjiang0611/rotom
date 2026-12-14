import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	FRICTION_ACK,
	FRICTION_CATEGORIES,
	FRICTION_SCHEMA_V1,
	FRICTION_TOOL_NAME,
	MAX_FRICTION_COMPONENT_CHARS,
	MAX_FRICTION_SUMMARY_CHARS,
	appendFrictionRecord,
	buildFrictionRecord,
	frictionFingerprint,
} from "./friction.ts";
import { extensionHarness } from "./trace-test-fixtures.ts";

function makeSessionCtx(root: string, overrides: Record<string, unknown> = {}) {
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
	const sessionFile = join(sessionDir, "session.jsonl");
	writeFileSync(sessionFile, '{"type":"session"}\n', { mode: 0o600 });
	return {
		hasUI: false,
		mode: "print",
		model: { provider: "qoder", id: "dfmodel", api: "openai-completions" },
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionId: () => "sess-friction-1",
		},
		ui: { notify() {} },
		...overrides,
	};
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(vars)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return Promise.resolve(fn()).finally(() => {
		for (const [key, value] of saved.entries()) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

test("interactive TUI sessions do not register report_friction by default", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-friction-tui-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await withEnv({ ROTOM_OBSERVABILITY: undefined, ROTOM_FRICTION_TOOL: undefined, ROTOM_LOOP_DIR: join(root, "loop") }, async () => {
		const harness = extensionHarness();
		const ctx = makeSessionCtx(root, { hasUI: true, mode: "interactive" });
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.tools.has(FRICTION_TOOL_NAME), false);
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	});
});

test("ROTOM_FRICTION_TOOL=1 opts interactive sessions in, but ROTOM_OBSERVABILITY=0 and --no-session always block it", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-friction-gates-"));
	t.after(() => rm(root, { recursive: true, force: true }));

	await withEnv({ ROTOM_OBSERVABILITY: undefined, ROTOM_FRICTION_TOOL: "1", ROTOM_LOOP_DIR: join(root, "loop") }, async () => {
		const harness = extensionHarness();
		const ctx = makeSessionCtx(root, { hasUI: true, mode: "interactive" });
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.tools.has(FRICTION_TOOL_NAME), true);
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	});

	await withEnv({ ROTOM_OBSERVABILITY: "0", ROTOM_FRICTION_TOOL: "1", ROTOM_LOOP_DIR: join(root, "loop") }, async () => {
		const harness = extensionHarness();
		const ctx = makeSessionCtx(root, { hasUI: false });
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.tools.has(FRICTION_TOOL_NAME), false);
	});

	await withEnv({ ROTOM_OBSERVABILITY: undefined, ROTOM_FRICTION_TOOL: "1", ROTOM_LOOP_DIR: join(root, "loop") }, async () => {
		const harness = extensionHarness();
		const ctx = makeSessionCtx(root, {
			hasUI: false,
			sessionManager: { getSessionFile: () => undefined, getSessionId: () => "ephemeral" },
		});
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		assert.equal(harness.tools.has(FRICTION_TOOL_NAME), false);
	});
});

test("unattended session registers report_friction with exact contract, writes sanitized 0600 JSONL, and returns fixed ack", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-friction-write-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const loopDir = join(root, "loop");
	const frictionFile = join(loopDir, "friction.jsonl");

	await withEnv({ ROTOM_OBSERVABILITY: undefined, ROTOM_FRICTION_TOOL: undefined, ROTOM_LOOP_DIR: loopDir }, async () => {
		const harness = extensionHarness();
		const ctx = makeSessionCtx(root, { hasUI: false });
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);

		const tool = harness.tools.get(FRICTION_TOOL_NAME);
		assert.ok(tool, "unattended session should register report_friction");
		assert.equal(tool.exposure, "model-only");
		assert.equal(tool.executionMode, "sequential");
		assert.match(tool.description, /secrets|credentials/iu);
		assert.match(tool.description, /raw file contents/iu);
		assert.deepEqual(tool.parameters.properties.category.enum, [...FRICTION_CATEGORIES]);
		assert.equal(tool.parameters.properties.component.maxLength, MAX_FRICTION_COMPONENT_CHARS);
		assert.equal(tool.parameters.properties.summary.maxLength, MAX_FRICTION_SUMMARY_CHARS);
		assert.equal(tool.parameters.additionalProperties, false);

		const result = await tool.execute(
			"call-1",
			{
				category: "tool_bug",
				component: "  browser_inspect\n" + "x".repeat(200),
				summary: "Authorization: Bearer super-secret-token-value\napi_key=my_secret_key_999 failed when reading tab\t" + "y".repeat(600),
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(result.content[0].text, FRICTION_ACK);

		// Second identical call produces the same deduplication fingerprint.
		const result2 = await tool.execute(
			"call-2",
			{
				category: "tool_bug",
				component: "  browser_inspect\n" + "x".repeat(200),
				summary: "Authorization: Bearer super-secret-token-value\napi_key=my_secret_key_999 failed when reading tab\t" + "y".repeat(600),
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(result2.content[0].text, FRICTION_ACK);

		assert.equal(statSync(loopDir).mode & 0o777, 0o700);
		assert.equal(statSync(frictionFile).mode & 0o777, 0o600);
		const raw = readFileSync(frictionFile, "utf8");
		assert.equal(raw.includes("super-secret-token-value"), false);
		assert.equal(raw.includes("my_secret_key_999"), false);

		const records = raw.trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(records.length, 2);
		assert.equal(records[0].schema, FRICTION_SCHEMA_V1);
		assert.equal(records[0].category, "tool_bug");
		assert.equal(records[0].component.length, MAX_FRICTION_COMPONENT_CHARS);
		assert.equal(records[0].summary.length, MAX_FRICTION_SUMMARY_CHARS);
		assert.equal(records[0].sessionId, "sess-friction-1");
		assert.deepEqual(records[0].model, { provider: "qoder", id: "dfmodel", api: "openai-completions" });
		assert.match(records[0].fingerprint, /^[0-9a-f]{16}$/u);
		assert.equal(records[0].fingerprint, records[1].fingerprint);
		assert.equal(records[0].fingerprint, frictionFingerprint("tool_bug", records[0].component, records[0].summary));

		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	});
});

test("privacy and symlink rejection: symlinks and wide permissions are rejected without touching targets, and tool stays non-blocking", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-friction-sec-"));
	t.after(() => rm(root, { recursive: true, force: true }));

	// 1. Symlink file at friction.jsonl
	const loopDir1 = join(root, "loop1");
	mkdirSync(loopDir1, { mode: 0o700 });
	const victim = join(root, "victim.txt");
	writeFileSync(victim, "untouched\n", { mode: 0o600 });
	const linkedFile = join(loopDir1, "friction.jsonl");
	symlinkSync(victim, linkedFile);

	const rec = buildFrictionRecord({ category: "stale_doc", component: "skills", summary: "outdated flag" }, { sessionId: "s1" });
	await assert.rejects(() => appendFrictionRecord(rec, { path: linkedFile }));
	assert.equal(readFileSync(victim, "utf8"), "untouched\n");

	// Tool call remains passive and returns exact fixed ack without touching victim.
	await withEnv({ ROTOM_OBSERVABILITY: undefined, ROTOM_FRICTION_TOOL: undefined, ROTOM_LOOP_DIR: loopDir1 }, async () => {
		const harness = extensionHarness();
		const ctx = makeSessionCtx(root, { hasUI: false });
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, ctx);
		const tool = harness.tools.get(FRICTION_TOOL_NAME);
		const ack = await tool.execute("c1", { category: "stale_doc", component: "skills", summary: "outdated flag" }, undefined, undefined, ctx);
		assert.equal(ack.content[0].text, FRICTION_ACK);
		assert.equal(readFileSync(victim, "utf8"), "untouched\n");
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	});

	// 2. Symlink directory at ROTOM_LOOP_DIR
	const realDir = join(root, "real-dir");
	mkdirSync(realDir, { mode: 0o700 });
	const linkedDir = join(root, "linked-loop");
	symlinkSync(realDir, linkedDir);
	await assert.rejects(() => appendFrictionRecord(rec, { path: join(linkedDir, "friction.jsonl") }));
	assert.equal(existsSync(join(realDir, "friction.jsonl")), false);

	// 3. Group/world readable directory
	const wideDir = join(root, "wide-loop");
	mkdirSync(wideDir, { mode: 0o755 });
	chmodSync(wideDir, 0o755);
	await assert.rejects(() => appendFrictionRecord(rec, { path: join(wideDir, "friction.jsonl") }));
	assert.equal(existsSync(join(wideDir, "friction.jsonl")), false);

	// 4. Group/world readable existing friction.jsonl
	const loopDir4 = join(root, "loop4");
	mkdirSync(loopDir4, { mode: 0o700 });
	const wideFile = join(loopDir4, "friction.jsonl");
	writeFileSync(wideFile, "", { mode: 0o644 });
	chmodSync(wideFile, 0o644);
	await assert.rejects(() => appendFrictionRecord(rec, { path: wideFile }));
	assert.equal(readFileSync(wideFile, "utf8"), "");
});

test("bounded file size rotates friction.jsonl to .1 and rejects symlinked backup", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-friction-rot-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const loopDir = join(root, "loop");
	const filePath = join(loopDir, "friction.jsonl");

	const r1 = buildFrictionRecord({ category: "other", component: "comp-1", summary: "first report payload" }, { sessionId: "s1" });
	const r2 = buildFrictionRecord({ category: "other", component: "comp-2", summary: "second report payload" }, { sessionId: "s1" });
	const singleSize = Buffer.byteLength(`${JSON.stringify(r1)}\n`, "utf8");
	const cap = singleSize + 20;

	const first = await appendFrictionRecord(r1, { path: filePath, maxBytes: cap });
	assert.equal(first.rotated, false);
	const second = await appendFrictionRecord(r2, { path: filePath, maxBytes: cap });
	assert.equal(second.rotated, true);
	assert.equal(JSON.parse(readFileSync(`${filePath}.1`, "utf8").trim()).component, "comp-1");
	assert.equal(JSON.parse(readFileSync(filePath, "utf8").trim()).component, "comp-2");
	assert.equal(statSync(filePath).mode & 0o777, 0o600);

	// Symlinked backup path refuses rotation
	const victim = join(root, "backup-victim.txt");
	writeFileSync(victim, "keep-me\n", { mode: 0o600 });
	await rm(`${filePath}.1`);
	symlinkSync(victim, `${filePath}.1`);
	const r3 = buildFrictionRecord({ category: "other", component: "comp-3", summary: "third report payload" }, { sessionId: "s1" });
	await assert.rejects(() => appendFrictionRecord(r3, { path: filePath, maxBytes: cap }));
	assert.equal(readFileSync(victim, "utf8"), "keep-me\n");
});

test("reloading into an ineligible session deactivates report_friction and suppresses writes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rotom-friction-reload-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const loopDir = join(root, "loop");
	let activeTools = ["read", "bash"];

	await withEnv({ ROTOM_OBSERVABILITY: undefined, ROTOM_FRICTION_TOOL: undefined, ROTOM_LOOP_DIR: loopDir }, async () => {
		const tools = new Map<string, any>();
		const harness = extensionHarness({
			registerTool(def: any) {
				tools.set(def.name, def);
				if (!activeTools.includes(def.name)) activeTools = [...activeTools, def.name];
			},
			getActiveTools: () => activeTools,
			setActiveTools: (next: string[]) => { activeTools = [...next]; },
		});
		const unattendedCtx = makeSessionCtx(root, { hasUI: false });
		await harness.emit("session_start", { type: "session_start", reason: "startup" }, unattendedCtx);
		assert.equal(activeTools.includes(FRICTION_TOOL_NAME), true);

		// Reload into interactive UI session -> deactivated & writes suppressed.
		const interactiveCtx = makeSessionCtx(root, { hasUI: true, mode: "interactive" });
		await harness.emit("session_start", { type: "session_start", reason: "reload" }, interactiveCtx);
		assert.equal(activeTools.includes(FRICTION_TOOL_NAME), false);

		const ack = await tools.get(FRICTION_TOOL_NAME).execute(
			"c1",
			{ category: "contradiction", component: "policy", summary: "should not write" },
			undefined,
			undefined,
			interactiveCtx,
		);
		assert.equal(ack.content[0].text, FRICTION_ACK);
		assert.equal(existsSync(join(loopDir, "friction.jsonl")), false);

		// Reload back into unattended -> re-activated.
		await harness.emit("session_start", { type: "session_start", reason: "reload" }, unattendedCtx);
		assert.equal(activeTools.includes(FRICTION_TOOL_NAME), true);
		await harness.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, unattendedCtx);
	});
});
