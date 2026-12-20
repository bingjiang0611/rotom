import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";

import { AGENT_DIR, LAUNCHER, withFakePi } from "./verify-pi-runtime-fixtures.mjs";

test("launcher 保留 Pi 原生 resource 参数并继续固定加载产品资源", () => withFakePi({}, async ({ root }) => {
	const capture = join(root, "resource-args-capture.json");
	const userArgs = [
		"--extension", "/tmp/other.ts",
		"--no-extensions",
		"--skill", "/tmp/other-skill",
		"--no-skills",
		"--prompt-template", "/tmp/other-prompt",
		"--no-prompt-templates",
		"--print", "resource args",
	];
	execFileSync(LAUNCHER, userArgs, {
		env: {
			...process.env,
			HOME: join(root, "home"),
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			ROTOM_NODE: process.execPath,
			ROTOM_TEST_CAPTURE: capture,
		},
	});
	const invocation = JSON.parse(readFileSync(capture, "utf8"));
	assert.deepEqual(invocation.argv.slice(-userArgs.length), userArgs);
	// Pi leaves the launcher's own leading arguments out of the resume command a terminal runs (OSC 7577):
	// that command starts this launcher, which adds them again.
	assert.deepEqual(invocation.argv.slice(Number(invocation.launcherArgCount)), userArgs);
	assert.deepEqual(invocation.argv.slice(0, 14), [
		"--extension", resolve(AGENT_DIR, "extensions/observability"),
		"--extension", resolve(AGENT_DIR, "extensions/browser/index.ts"),
		"--extension", resolve(AGENT_DIR, "extensions/coding-policy/index.ts"),
		"--extension", resolve(AGENT_DIR, "extensions/context-layers/index.ts"),
		"--extension", resolve(AGENT_DIR, "extensions/tasklist/index.ts"),
		"--extension", resolve(AGENT_DIR, "extensions/third-party"),
		"--extension", resolve(AGENT_DIR, "extensions/qoder/index.ts"),
	]);
}));

test("launcher 将 Pi package 管理命令原样交给运行时且不创建会话 store", () => withFakePi({}, async ({ root }) => {
	const home = join(root, "package-home");
	const cleanEnvironment = { ...process.env };
	delete cleanEnvironment.PI_SUBAGENTS_EXECUTION_SCOPE;
	delete cleanEnvironment.PI_SUBAGENTS_TEMP_ROOT;
	const packageCommands = [
		["install", "npm:@foo/bar@1.0.0"],
		["remove", "npm:@foo/bar"],
		["list"],
		["config"],
		["mcp", "list", "--json"],
		["update", "--extensions"],
		["update", "--extension", "npm:@foo/bar"],
	];
	for (const [index, args] of packageCommands.entries()) {
		const capture = join(root, `package-command-${index}.json`);
		execFileSync(LAUNCHER, args, {
			env: {
				...cleanEnvironment,
				HOME: home,
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
			},
		});
		const invocation = JSON.parse(readFileSync(capture, "utf8"));
		assert.deepEqual(invocation.argv, args);
		assert.equal(invocation.productVersion, JSON.parse(readFileSync(join(AGENT_DIR, "package.json"), "utf8")).version);
		assert.equal(invocation.subagentTempRoot, undefined);
	}
	assert.equal(existsSync(join(home, ".local/state/rotom/subagent-store")), false);
}));

test("launcher 将产品 update 路由到独立 updater，并拒绝合并外部写入", () => withFakePi({}, async ({ root }) => {
	const help = spawnSync(LAUNCHER, ["update", "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /rotom update \[--force\]/u);
	assert.match(help.stdout, /rotom update --extensions/u);

	const productRoot = join(root, "update-product");
	const launcher = join(productRoot, "bin/rotom-launcher");
	const updater = join(productRoot, "runtime/update-product.mjs");
	mkdirSync(join(productRoot, "bin"), { recursive: true });
	mkdirSync(join(productRoot, "runtime"), { recursive: true });
	cpSync(LAUNCHER, launcher);
	chmodSync(launcher, 0o700);
	writeFileSync(updater, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.ROTOM_TEST_CAPTURE, JSON.stringify(process.argv.slice(2)));\n`);
	for (const [index, { args, expected }] of [
		{ args: ["update"], expected: [] },
		{ args: ["update", "--self"], expected: [] },
		{ args: ["update", "self"], expected: [] },
		{ args: ["update", "pi"], expected: [] },
		{ args: ["update", "--force"], expected: ["--force"] },
		{ args: ["update", "--self", "--force"], expected: ["--force"] },
	].entries()) {
		const capture = join(root, `product-update-${index}.json`);
		execFileSync(launcher, args, {
			env: { ...process.env, ROTOM_NODE: process.execPath, ROTOM_TEST_CAPTURE: capture },
		});
		assert.deepEqual(JSON.parse(readFileSync(capture, "utf8")), expected);
	}

	const combined = spawnSync(LAUNCHER, ["update", "--all"], { encoding: "utf8" });
	assert.equal(combined.status, 2);
	assert.match(combined.stderr, /请依次运行 rotom update 和 rotom update --extensions/u);
}));
