import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { verifyPiRuntime } from "./verify-pi-runtime.mjs";

import { AGENT_DIR, LAUNCHER, resourceDeclarations, installRejectingLowNode, installHerdrPiExtension, withFakePi } from "./verify-pi-runtime-fixtures.mjs";

test("launcher 不因 HOME 中存在未声明的 recorder 就自动加载它", () => withFakePi({}, async ({ root }) => {
	const businessCwd = mkdtempSync(join(tmpdir(), "rotom-private-addon-"));
	const home = join(root, "home");
	const packageRoot = join(home, ".local/lib/node_modules/private-recorder");
	const extension = join(packageRoot, "integrations/recorder.mjs");
	const capture = join(root, "addon-capture.json");
	try {
		mkdirSync(join(packageRoot, "integrations"), { recursive: true });
		writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "private-recorder", version: "1.0.0" }));
		writeFileSync(extension, "throw new Error('must not load');\n");
		execFileSync(LAUNCHER, ["--print", "fixture"], {
			cwd: businessCwd,
			env: {
				...process.env,
				HOME: realpathSync(home),
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
			},
		});
		const invocation = JSON.parse(readFileSync(capture, "utf8"));
		const extensionPaths = invocation.argv.flatMap((argument, index, argv) => argument === "--extension" ? [argv[index + 1]] : []);
		assert.equal(extensionPaths.includes(realpathSync(extension)), false);
		assert.equal(extensionPaths.length, 7);
		await assert.rejects(verifyPiRuntime({ executable: process.env.ROTOM_PI, agentDir: AGENT_DIR,
			resourceDeclarations: [...resourceDeclarations(), `unknown-extension:${extension}`] }), /可选资源声明不受支持/u);
	} finally {
		rmSync(businessCwd, { recursive: true, force: true });
	}
}));

test("launcher 在 Herdr pane 中加载 Pi integration，版本升级不阻断启动", () => withFakePi({}, async ({ root }) => {
	const businessCwd = mkdtempSync(join(tmpdir(), "rotom-herdr-"));
	const home = join(root, "home");
	const extension = installHerdrPiExtension(home);
	const capture = join(root, "herdr-capture.json");
	try {
		execFileSync(LAUNCHER, ["--print", "herdr"], {
			cwd: businessCwd,
			env: {
				...process.env,
				HOME: realpathSync(home),
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
				HERDR_ENV: "1",
				HERDR_SOCKET_PATH: join(root, "herdr.sock"),
				HERDR_PANE_ID: "w1:p1",
			},
		});
		const invocation = JSON.parse(readFileSync(capture, "utf8"));
		const extensionPaths = invocation.argv.flatMap((argument, index, argv) => argument === "--extension" ? [argv[index + 1]] : []);
		assert.equal(extensionPaths.includes(realpathSync(extension)), true);

		for (const version of ["9", "42", "future-revision"]) {
			installHerdrPiExtension(home, version);
			await verifyPiRuntime({ executable: process.env.ROTOM_PI, agentDir: AGENT_DIR,
				resourceDeclarations: [...resourceDeclarations(), `herdr-extension:${realpathSync(extension)}`] });
		}
		writeFileSync(extension, readFileSync(extension, "utf8").replace(/^\/\/ HERDR_INTEGRATION_VERSION=.*\n/mu, ""));
		await verifyPiRuntime({ executable: process.env.ROTOM_PI, agentDir: AGENT_DIR,
			resourceDeclarations: [...resourceDeclarations(), `herdr-extension:${realpathSync(extension)}`] });
		writeFileSync(extension, readFileSync(extension, "utf8").replace("HERDR_INTEGRATION_ID=pi", "HERDR_INTEGRATION_ID=claude"));
		const rejected = spawnSync(LAUNCHER, ["--print", "herdr"], {
			cwd: businessCwd,
			encoding: "utf8",
			env: {
				...process.env,
				HOME: realpathSync(home),
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
				HERDR_ENV: "1",
				HERDR_SOCKET_PATH: join(root, "herdr.sock"),
				HERDR_PANE_ID: "w1:p1",
			},
		});
		assert.notEqual(rejected.status, 0);
		assert.match(rejected.stderr, /Herdr Pi extension identity 不可信/u);
		installHerdrPiExtension(home);
		writeFileSync(extension, readFileSync(extension, "utf8").replace("// installed by herdr", "// installed by someone else"));
		await assert.rejects(verifyPiRuntime({ executable: process.env.ROTOM_PI, agentDir: AGENT_DIR,
			resourceDeclarations: [...resourceDeclarations(), `herdr-extension:${realpathSync(extension)}`] }), /identity 不可信/u);
		const target = join(root, "extension.ts");
		writeFileSync(target, readFileSync(extension, "utf8"));
		rmSync(extension);
		symlinkSync(target, extension);
		await assert.rejects(verifyPiRuntime({ executable: process.env.ROTOM_PI, agentDir: AGENT_DIR,
			resourceDeclarations: [...resourceDeclarations(), `herdr-extension:${extension}`] }), /不是普通文件/u);
	} finally {
		rmSync(businessCwd, { recursive: true, force: true });
	}
}));

test("ROTOM_PI 覆盖 PATH，并固定执行通过验证的 canonical Pi", () => withFakePi({}, async ({ root: pathRoot }) => {
	await withFakePi({ version: "0.85.0" }, async ({ root: overrideRoot, executable }) => {
		const businessCwd = mkdtempSync(join(tmpdir(), "rotom-pi-override-"));
		const capture = join(overrideRoot, "pi-override-capture.json");
		try {
			execFileSync(LAUNCHER, ["--print", "pi override"], {
				cwd: businessCwd,
				env: {
					...process.env,
					HOME: join(overrideRoot, "home"),
					PATH: `${join(pathRoot, "bin")}:${process.env.PATH ?? ""}`,
					ROTOM_NODE: process.execPath,
					ROTOM_PI: executable,
					ROTOM_TEST_CAPTURE: capture,
				},
			});
			const invocation = JSON.parse(readFileSync(capture, "utf8"));
			assert.equal(invocation.verifiedPiExecutable, realpathSync(executable));
		} finally {
			rmSync(businessCwd, { recursive: true, force: true });
		}
	});
}));

test("launcher 复用 Claude Code 用户 skill，并发现 cwd 到 Git 根的项目 skill", () => withFakePi({}, async ({ root }) => {
	const home = join(root, "home");
	const repository = join(root, "business-repository");
	const nestedCwd = join(repository, "packages/frontend");
	const userSkills = join(home, ".claude/skills");
	const rootSkills = join(repository, ".claude/skills");
	const nestedSkills = join(nestedCwd, ".claude/skills");
	const capture = join(root, "claude-skills-capture.json");
	for (const skillRoot of [userSkills, rootSkills, nestedSkills]) {
		mkdirSync(join(skillRoot, "fixture"), { recursive: true });
		writeFileSync(join(skillRoot, "fixture/SKILL.md"), "---\nname: fixture\ndescription: Claude Code compatibility fixture.\n---\n");
	}
	mkdirSync(join(repository, ".git"), { recursive: true });

	try {
		execFileSync(LAUNCHER, ["--print", "claude skills"], {
			cwd: nestedCwd,
			env: {
				...process.env,
				HOME: home,
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
			},
		});
		const invocation = JSON.parse(readFileSync(capture, "utf8"));
		const skillPaths = invocation.argv.flatMap((argument, index, argv) => argument === "--skill" ? [argv[index + 1]] : []);
		assert.deepEqual(skillPaths.slice(-3), [userSkills, realpathSync(rootSkills), realpathSync(nestedSkills)]);

		execFileSync(LAUNCHER, ["--no-approve", "--print", "user skills only"], {
			cwd: nestedCwd,
			env: {
				...process.env,
				HOME: home,
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
			},
		});
		const untrustedInvocation = JSON.parse(readFileSync(capture, "utf8"));
		const untrustedSkillPaths = untrustedInvocation.argv.flatMap((argument, index, argv) => argument === "--skill" ? [argv[index + 1]] : []);
		assert.equal(untrustedSkillPaths.includes(userSkills), true);
		assert.equal(untrustedSkillPaths.includes(realpathSync(rootSkills)), false);
		assert.equal(untrustedSkillPaths.includes(realpathSync(nestedSkills)), false);

		const noGitParentSkills = join(root, "no-git/.claude/skills");
		const noGitCwd = join(root, "no-git/child");
		mkdirSync(join(noGitParentSkills, "fixture"), { recursive: true });
		mkdirSync(noGitCwd, { recursive: true });
		writeFileSync(join(noGitParentSkills, "fixture/SKILL.md"), "---\nname: fixture\ndescription: Must not leak into a non-Git child.\n---\n");
		execFileSync(LAUNCHER, ["--print", "non-git boundary"], {
			cwd: noGitCwd,
			env: {
				...process.env,
				HOME: home,
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
			},
		});
		const noGitInvocation = JSON.parse(readFileSync(capture, "utf8"));
		assert.equal(noGitInvocation.argv.includes(realpathSync(noGitParentSkills)), false);
	} finally {
		rmSync(repository, { recursive: true, force: true });
	}
}));

test("launcher 主路径只启动一个 Node 进程", () => withFakePi({}, async ({ root }) => {
	const wrapper = join(root, "counting-node");
	const count = join(root, "node-invocations");
	const capture = join(root, "runtime-capture.json");
	writeFileSync(wrapper, `#!/bin/sh\nprintf '1\\n' >> "$ROTOM_NODE_CAPTURE"\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
	chmodSync(wrapper, 0o700);
	const env = {
		...process.env,
		HOME: join(root, "home"),
		PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
		ROTOM_NODE: wrapper,
		ROTOM_NODE_CAPTURE: count,
		ROTOM_TEST_CAPTURE: capture,
	};
	delete env.PI_SUBAGENTS_EXECUTION_SCOPE;
	delete env.PI_SUBAGENTS_TEMP_ROOT;
	const result = spawnSync(LAUNCHER, ["--print", "probe"], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(readFileSync(count, "utf8"), "1\n");
	assert.equal(existsSync(capture), true);
}));

test("launcher 默认低版本 Node 拒绝，ROTOM_NODE 选择的 Node 同时运行 verifier 与 Pi", () => withFakePi({}, async ({ root }) => {
	installRejectingLowNode(root);
	const businessCwd = mkdtempSync(join(tmpdir(), "rotom-node-override-"));
	const capture = join(root, "node-override-capture.json");
	try {
		const isolatedHome = join(root, "node-test-home");
		mkdirSync(isolatedHome, { recursive: true });
		const defaultEnv = { ...process.env, HOME: isolatedHome, PATH: `${join(root, "bin")}:/usr/bin:/bin`, ROTOM_TEST_CAPTURE: capture };
		delete defaultEnv.ROTOM_NODE;
		const rejected = spawnSync(LAUNCHER, ["--version"], { cwd: businessCwd, encoding: "utf8", env: defaultEnv });
		assert.notEqual(rejected.status, 0);
		assert.match(rejected.stderr, /Node runtime 22\.23\.1.*要求 >=24\.0\.0/);

		execFileSync(LAUNCHER, ["--print", "node override", "--", "tail"], {
			cwd: businessCwd,
			env: { ...defaultEnv, ROTOM_NODE: process.execPath },
		});
		const invocation = JSON.parse(readFileSync(capture, "utf8"));
		assert.equal(invocation.cwd, realpathSync(businessCwd));
		assert.equal(invocation.nodeExecutable, realpathSync(process.execPath));
		assert.equal(invocation.nodeVersion, process.versions.node);
		assert.equal(invocation.verifiedPiExecutable, realpathSync(join(root, "bin/pi")));
		assert.deepEqual(invocation.argv.slice(-4), ["--print", "node override", "--", "tail"]);
	} finally {
		rmSync(businessCwd, { recursive: true, force: true });
	}
}));

test("launcher 拒绝空或非法 Subagent session spawn limit", () => withFakePi({}, async ({ root }) => {
	for (const limit of ["", "invalid", "-1", "1.5"]) {
		const result = spawnSync(LAUNCHER, ["--version"], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, ROTOM_NODE: process.execPath, PI_SUBAGENT_MAX_SPAWNS_PER_SESSION: limit },
		});
		assert.equal(result.status, 2, JSON.stringify(limit));
		assert.match(result.stderr, /PI_SUBAGENT_MAX_SPAWNS_PER_SESSION 必须是非负整数/u);
	}
}));

test("launcher 拒绝非绝对、不存在或夹带参数的 ROTOM_NODE", () => withFakePi({}, async ({ root }) => {
	for (const nodeOverride of ["node", "/definitely/missing/rotom-node", `${process.execPath} --version`]) {
		const result = spawnSync(LAUNCHER, ["--version"], {
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, ROTOM_NODE: nodeOverride },
		});
		assert.equal(result.status, 2, nodeOverride);
		assert.match(result.stderr, /ROTOM_NODE 必须是绝对|Node 路径不存在/);
	}
}));

test("launcher 拒绝非绝对、不存在或夹带参数的 ROTOM_PI", () => withFakePi({}, async ({ root }) => {
	for (const piOverride of ["pi", "/definitely/missing/rotom-pi", `${join(root, "bin/pi")} --version`]) {
		const result = spawnSync(LAUNCHER, ["--version"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_PI: piOverride,
			},
		});
		assert.equal(result.status, 2, piOverride);
		assert.match(result.stderr, /ROTOM_PI 必须是绝对|Pi 路径不存在/);
	}
}));

test("launcher 默认选择 scoped execution store，并对 opt-out、非法值和身份漂移 fail closed", () => withFakePi({}, async ({ root }) => {
	const home = join(root, "home");
	const store = join(home, ".local/state/rotom/subagent-store");
	const marker = join(store, ".owned-process-groups-v2.json");
	const base = { ...process.env, HOME: home, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, ROTOM_NODE: process.execPath };
	delete base.PI_SUBAGENTS_EXECUTION_SCOPE;
	delete base.PI_SUBAGENTS_TEMP_ROOT;

	// A read-only identity probe must not create runtime state.
	const probe = spawnSync(LAUNCHER, ["--version"], { encoding: "utf8", env: base });
	assert.equal(probe.status, 0, probe.stderr);
	assert.equal(existsSync(store), false);

	const defaultCapture = join(root, "scope-default-capture.json");
	execFileSync(LAUNCHER, ["--print"], { env: { ...base, ROTOM_TEST_CAPTURE: defaultCapture } });
	const defaults = JSON.parse(readFileSync(defaultCapture, "utf8"));
	assert.equal(defaults.executionScope, "owned-process-groups-v2");
	assert.equal(defaults.subagentTempRoot, store);
	const created = JSON.parse(readFileSync(marker, "utf8"));
	assert.equal(created.version, 3);
	assert.equal(created.scope, "owned-process-groups-v2");

	// Startup is idempotent: an existing anchor is reused, never replaced.
	const reuseCapture = join(root, "scope-reuse-capture.json");
	execFileSync(LAUNCHER, ["--print"], { env: { ...base, ROTOM_TEST_CAPTURE: reuseCapture } });
	assert.equal(JSON.parse(readFileSync(reuseCapture, "utf8")).subagentTempRoot, store);
	assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), created);

	// Explicit empty selects the legacy scope without creating or touching a store.
	const optOutHome = join(root, "opt-out-home");
	mkdirSync(optOutHome, { recursive: true });
	const optOutCapture = join(root, "scope-opt-out-capture.json");
	execFileSync(LAUNCHER, ["--print"], { env: { ...base, HOME: optOutHome, PI_SUBAGENTS_EXECUTION_SCOPE: "", ROTOM_TEST_CAPTURE: optOutCapture } });
	const optOut = JSON.parse(readFileSync(optOutCapture, "utf8"));
	assert.equal(optOut.executionScope, "");
	assert.equal(optOut.subagentTempRoot, undefined);
	assert.equal(existsSync(join(optOutHome, ".local/state/rotom/subagent-store")), false);

	// An explicit base is honored, but only as an absolute path.
	const explicitBase = join(root, "explicit-store");
	const explicitCapture = join(root, "scope-explicit-capture.json");
	execFileSync(LAUNCHER, ["--print"], { env: { ...base, PI_SUBAGENTS_TEMP_ROOT: explicitBase, ROTOM_TEST_CAPTURE: explicitCapture } });
	assert.equal(JSON.parse(readFileSync(explicitCapture, "utf8")).subagentTempRoot, explicitBase);
	assert.equal(JSON.parse(readFileSync(join(explicitBase, ".owned-process-groups-v2.json"), "utf8")).version, 3);

	const rejectedCapture = join(root, "scope-rejected-capture.json");
	for (const [label, environment, status, pattern] of [
		["未来 scope", { PI_SUBAGENTS_EXECUTION_SCOPE: "owned-process-groups-v3" }, 2, /不支持的 PI_SUBAGENTS_EXECUTION_SCOPE/u],
		["空白 scope", { PI_SUBAGENTS_EXECUTION_SCOPE: " " }, 2, /不支持的 PI_SUBAGENTS_EXECUTION_SCOPE/u],
		["相对 store", { PI_SUBAGENTS_TEMP_ROOT: "relative-store" }, 2, /必须是绝对目录路径/u],
		["空 store", { PI_SUBAGENTS_TEMP_ROOT: "" }, 2, /必须是绝对目录路径/u],
		["缺少 HOME", { HOME: "" }, 2, /需要 HOME/u],
	]) {
		const result = spawnSync(LAUNCHER, ["--print"], { encoding: "utf8", env: { ...base, ...environment, ROTOM_TEST_CAPTURE: rejectedCapture } });
		assert.equal(result.status, status, `${label}: ${result.stderr}`);
		assert.match(result.stderr, pattern, label);
		assert.equal(existsSync(rejectedCapture), false, `${label} must fail before Pi starts`);
	}

	// Supported POSIX mounts can renumber device IDs across a reboot. A consistent
	// topology remap is accepted without rewriting the persistent anchor.
	const remapped = { ...created };
	for (const field of ["device", "baseDevice", "leaseDevice", "sessionDevice"]) remapped[field] = String(BigInt(remapped[field]) + 2n);
	writeFileSync(marker, JSON.stringify(remapped));
	const remapCapture = join(root, "scope-device-remap-capture.json");
	execFileSync(LAUNCHER, ["--print"], { env: { ...base, ROTOM_TEST_CAPTURE: remapCapture } });
	assert.equal(JSON.parse(readFileSync(remapCapture, "utf8")).subagentTempRoot, store);
	assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), remapped);

	// Drifted, foreign or unreadable store identity aborts startup; it is never rebuilt.
	// The anchor itself defines the store id. Only a consistent device topology
	// remap is accepted; a single device field still fails closed.
	for (const contents of [JSON.stringify({ ...created, root: join(store, "other") }), JSON.stringify({ ...created, inode: "1" }), JSON.stringify({ ...created, device: String(BigInt(created.device) + 1n) }), JSON.stringify({ ...created, sessionRoot: join(store, "sessions-copy") }), "{ not json"]) {
		writeFileSync(marker, contents);
		const drift = spawnSync(LAUNCHER, ["--print"], { encoding: "utf8", env: { ...base, ROTOM_TEST_CAPTURE: rejectedCapture } });
		assert.equal(drift.status, 1, drift.stderr);
		assert.match(drift.stderr, /scoped execution store 不可用/u);
		assert.equal(existsSync(rejectedCapture), false);
		assert.equal(readFileSync(marker, "utf8"), contents, "a refused startup must not rewrite the anchor");
	}
}));
