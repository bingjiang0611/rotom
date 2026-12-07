import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

// The product surface of the internalized pi-background component. Its own behaviour
// (hand-off, wake-up, job_stop, shutdown, private logs) is tested in packages/rotom-background.

const JOB_TOOLS = ["job_start", "job_status", "job_stop"];

function findPiDist(): string {
	const candidates = [process.env.ROTOM_VERIFIED_PI_EXECUTABLE, process.env.ROTOM_PI];
	for (const directory of (process.env.PATH ?? "").split(":")) candidates.push(join(directory, "pi"));
	for (const candidate of candidates) {
		if (!candidate || !existsSync(candidate)) continue;
		let directory = dirname(realpathSync(candidate));
		for (;;) {
			if (existsSync(join(directory, "core/extensions/loader.js"))) return directory;
			const parent = dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	}
	throw new Error("测试环境无法从 ROTOM_PI 或 PATH 中解析 Pi dist");
}

async function loadProduct(background?: string) {
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const saved = process.env.ROTOM_BACKGROUND;
	try {
		if (background === undefined) delete process.env.ROTOM_BACKGROUND;
		else process.env.ROTOM_BACKGROUND = background;
		const loaded = await loadExtensions([import.meta.dirname], process.cwd());
		assert.deepEqual(loaded.errors, []);
		return loaded.extensions[0];
	} finally {
		if (saved === undefined) delete process.env.ROTOM_BACKGROUND;
		else process.env.ROTOM_BACKGROUND = saved;
	}
}

test("job tools keep the component's own contract and take the model-only boundary", async (t) => {
	const workspace = mkdtempSync(join(tmpdir(), "rotom-background-contract-"));
	t.after(() => rmSync(workspace, { recursive: true, force: true }));
	const fixture = join(workspace, "native.ts");
	writeFileSync(fixture, `import background from ${JSON.stringify(join(import.meta.dirname, "node_modules/pi-background/extensions/background.ts"))};\nexport default function(pi) { background(pi); }\n`);
	const { loadExtensions } = await import(pathToFileURL(join(findPiDist(), "core/extensions/loader.js")).href);
	const native = await loadExtensions([fixture], workspace);
	assert.deepEqual(native.errors, []);
	const product = await loadProduct();
	for (const name of JOB_TOOLS) {
		const expected = native.extensions[0].tools.get(name)?.definition;
		const actual = product.tools.get(name)?.definition;
		assert.ok(expected && actual, name);
		assert.deepEqual(JSON.parse(JSON.stringify(actual.parameters)), JSON.parse(JSON.stringify(expected.parameters)), `${name}: schema drift`);
		assert.equal(actual.description, expected.description, `${name}: description drift`);
		assert.deepEqual(actual.promptGuidelines, expected.promptGuidelines, `${name}: guideline drift`);
		assert.equal(expected.exposure, undefined);
		assert.equal(actual.exposure, "model-only", `${name} must not run inside codemode`);
	}
	assert.ok(product.commands.has("jobs"), "missing /jobs");
	// The wrapper replaces Pi's bash at session_start through the raw API, never the control proxy.
	assert.equal(product.tools.has("bash"), false, "bash is not registered at load time");
	for (const name of ["bg_run", "bg_status", "bg_kill"]) assert.equal(product.tools.has(name), false, name);
	assert.equal(product.commands.has("bg"), false);
});

test("ROTOM_BACKGROUND=0 removes background jobs and leaves the other components", async () => {
	const product = await loadProduct("0");
	for (const name of JOB_TOOLS) assert.equal(product.tools.has(name), false, name);
	assert.equal(product.commands.has("jobs"), false);
	assert.equal(product.handlers.get("agent_before_settle")?.length ?? 0, 0, "no exit wait without the component");
	for (const name of ["act_ui", "subagent", "goal_continue", "ask_user_question"]) assert.ok(product.tools.has(name), name);
});
