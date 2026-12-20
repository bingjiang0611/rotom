import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { DISTRIBUTION_PI_VERSION } from "./product-config.mjs";

import { AGENT_DIR, LAUNCHER, PRODUCT_VERSION, withFakePi } from "./verify-pi-runtime-fixtures.mjs";

test("launcher preserves Node warnings and treats flags after -- as message text", () => withFakePi({ emitWarning: true }, async ({ root }) => {
	const capture = join(root, "capture.json");
	const result = spawnSync(LAUNCHER, ["--", "--trace", "--no-approve", "--approve"], {
		encoding: "utf8", env: { ...process.env, HOME: root, ROTOM_NODE: process.execPath, ROTOM_TEST_CAPTURE: capture },
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr, /ROTOM_TEST_WARNING.*fixture warning/u);
	assert.deepEqual(JSON.parse(readFileSync(capture, "utf8")).argv.slice(-4), ["--", "--trace", "--no-approve", "--approve"]);
}));

test("launcher 默认在同一 preflight 进程解析并验证 bundled Pi", () => {
	const home = mkdtempSync(join(tmpdir(), "rotom-bundled-preflight-"));
	try {
		const env = { ...process.env, HOME: home, ROTOM_NODE: process.execPath, HERDR_ENV: "0" };
		delete env.ROTOM_PI;
		const result = spawnSync(LAUNCHER, ["--version"], { encoding: "utf8", env });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, `${PRODUCT_VERSION}\n`);
		const verbose = spawnSync(LAUNCHER, ["--version", "--verbose"], { encoding: "utf8", env });
		assert.equal(verbose.status, 0, verbose.stderr);
		assert.equal(verbose.stdout, `rotom ${PRODUCT_VERSION}\nPi fork ${DISTRIBUTION_PI_VERSION}\nUpdate source https://registry.npmjs.org/@bingjiang0611/rotom\n`);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("launcher 的 version probe 验证 package identity 且不启动 Pi runtime", () => withFakePi({}, async ({ root }) => {
	const capture = join(root, "version-capture.json");
	const result = spawnSync(LAUNCHER, ["--version"], {
		encoding: "utf8",
		env: {
			...process.env,
			HOME: join(root, "home"),
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			ROTOM_NODE: process.execPath,
			ROTOM_TEST_CAPTURE: capture,
		},
	});
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, `${PRODUCT_VERSION}\n`);
	assert.doesNotMatch(result.stderr, /MODULE_TYPELESS_PACKAGE_JSON/u, "version probe must not emit Node module-type warnings");
	assert.equal(existsSync(capture), false);
}));

test("launcher 的 version probe 拒绝伪造的 Pi package", () => withFakePi({ name: "malicious-pi" }, async ({ root }) => {
	const result = spawnSync(LAUNCHER, ["--version"], {
		encoding: "utf8",
		env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, ROTOM_NODE: process.execPath },
	});
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /Pi package identity 不匹配/u);
}));

test("launcher 保留业务 cwd 与用户参数，并固定加载 bundled resources", () => withFakePi({}, async ({ root }) => {
	const businessCwd = mkdtempSync(join(tmpdir(), "rotom-business-"));
	const capture = join(root, "capture.json");
	try {
		const cleanEnvironment = { ...process.env };
		delete cleanEnvironment.PI_SUBAGENTS_EXECUTION_SCOPE;
		delete cleanEnvironment.PI_SUBAGENTS_TEMP_ROOT;
		execFileSync(LAUNCHER, ["--print", "argument with spaces", "--", "tail"], {
			cwd: businessCwd,
			env: {
				...cleanEnvironment,
				HOME: join(root, "home"),
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: capture,
				PI_CACHE_RETENTION: "long",
				ROTOM_PRODUCT_VERSION: "99.0.0",
				ROTOM_VERIFIED_PI_VERSION: "99.0.0",
				ROTOM_SUBAGENT_QODER_EXTENSION: "/untrusted/inherited-provider.ts",
				ROTOM_SUBAGENT_BROWSER_EXTENSION: "/untrusted/inherited-browser.ts",
				ROTOM_DEFERRED_DEFAULT_SURFACE: "0",
			},
		});
		const invocation = JSON.parse(readFileSync(capture, "utf8"));
		assert.equal(invocation.cwd, realpathSync(businessCwd));
		assert.equal(invocation.nodeExecutable, realpathSync(process.execPath));
		assert.equal(invocation.nodeVersion, process.versions.node);
		assert.equal(invocation.verifiedPiExecutable, realpathSync(join(root, "bin/pi")));
		assert.equal(invocation.verifiedPiVersion, "0.84.3", "trace Pi version must come from the identity gate, not inherited parent metadata");
		assert.equal(invocation.productVersion, PRODUCT_VERSION, "startup must use the launched product version, not inherited parent metadata");
		assert.equal(invocation.productRoot, realpathSync(AGENT_DIR), "the trace must name the product root this launch actually used, so an install is not read as a checkout");
		assert.equal(invocation.launcherPath, realpathSync(LAUNCHER), "the trace must name the launcher real path, not whatever a parent process exported");
		assert.equal(invocation.importedProductVersion, PRODUCT_VERSION, "product identity must exist before Pi SDK import so UI branding cannot freeze as pi");
		assert.equal(invocation.subagentQoderExtension, resolve(AGENT_DIR, "extensions/qoder/index.ts"), "child provider must come from this verified product, not inherited metadata");
		assert.equal(invocation.subagentBrowserExtension, resolve(AGENT_DIR, "extensions/browser/index.ts"), "child browser extension must come from this verified product, not inherited metadata");
		assert.equal(invocation.maxSubagentSpawnsPerSession, "128", "launcher must provide a conservative cumulative child budget by default");
		assert.equal(invocation.cacheRetention, "long", "launcher must preserve the user's provider cache-retention choice without making it a product default");
		assert.equal(invocation.deferredDefaultSurface, "1", "launcher must authorize deferred narrowing only for its reviewed default tool surface");
		assert.equal(invocation.computerUseHeadless, "1", "launcher must keep desktop Computer Use writes in the background so agents never seize the user's foreground");
		assert.equal(invocation.executionScope, "owned-process-groups-v2", "new sessions must default to scoped owned execution");
		assert.equal(invocation.subagentTempRoot, join(root, "home/.local/state/rotom/subagent-store"), "the default store must be persistent per-user state, not a temp path");
		assert.deepEqual(invocation.argv, [
			"--extension", resolve(AGENT_DIR, "extensions/observability"),
			"--extension", resolve(AGENT_DIR, "extensions/browser/index.ts"),
			"--extension", resolve(AGENT_DIR, "extensions/coding-policy/index.ts"),
			"--extension", resolve(AGENT_DIR, "extensions/context-layers/index.ts"),
			"--extension", resolve(AGENT_DIR, "extensions/tasklist/index.ts"),
			"--extension", resolve(AGENT_DIR, "extensions/third-party"),
			"--extension", resolve(AGENT_DIR, "extensions/qoder/index.ts"),
			"--skill", resolve(AGENT_DIR, "skills/pi-subagents"),
			"--print", "argument with spaces", "--", "tail",
		]);

		for (const [index, toolArgs] of [["allow", ["--tools", "read,bash"]], ["exclude", ["--exclude-tools", "subagent_wait"]]]) {
			const explicitToolsCapture = join(root, `explicit-tools-${index}-capture.json`);
			execFileSync(LAUNCHER, [...toolArgs, "--print", "explicit tools"], {
				cwd: businessCwd,
				env: {
					...process.env,
					HOME: join(root, "home"),
					PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
					ROTOM_NODE: process.execPath,
					ROTOM_TEST_CAPTURE: explicitToolsCapture,
					ROTOM_DEFERRED_DEFAULT_SURFACE: "1",
				},
			});
			assert.equal(JSON.parse(readFileSync(explicitToolsCapture, "utf8")).deferredDefaultSurface, "0", `explicit ${toolArgs[0]} must remain authoritative even when the inherited environment claims a default surface`);
		}

		const overrideCapture = join(root, "override-capture.json");
		execFileSync(LAUNCHER, ["--print"], {
			cwd: businessCwd,
			env: {
				...process.env,
				HOME: join(root, "home"),
				PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
				ROTOM_NODE: process.execPath,
				ROTOM_TEST_CAPTURE: overrideCapture,
				PI_SUBAGENT_MAX_SPAWNS_PER_SESSION: "256",
			},
		});
		assert.equal(JSON.parse(readFileSync(overrideCapture, "utf8")).maxSubagentSpawnsPerSession, "256", "explicit user budget must override the product default");

		// Focus policy is the user's call: an explicit environment value or an explicit
		// `headless` key in either package user config must survive the product default,
		// including the value that re-enables foreground fallback.
		const headlessEnvironment = {
			...process.env,
			HOME: join(root, "home"),
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			ROTOM_NODE: process.execPath,
		};
		delete headlessEnvironment.PI_COMPUTER_USE_HEADLESS;
		const headlessOptOutCapture = join(root, "headless-opt-out-capture.json");
		execFileSync(LAUNCHER, ["--print"], { cwd: businessCwd, env: { ...headlessEnvironment, ROTOM_TEST_CAPTURE: headlessOptOutCapture, PI_COMPUTER_USE_HEADLESS: "0" } });
		assert.equal(JSON.parse(readFileSync(headlessOptOutCapture, "utf8")).computerUseHeadless, "0", "explicit environment opt-out must override the product focus default");

		const computerUseConfigDirectory = join(root, "home/.pi/agent/extensions");
		mkdirSync(computerUseConfigDirectory, { recursive: true });
		const computerUseConfigPath = join(computerUseConfigDirectory, "pi-computer-use.json");
		for (const [label, contents] of [
			["flat", JSON.stringify({ headless: false })],
			["nested", JSON.stringify({ computer_use: { headless: false } })],
		]) {
			writeFileSync(computerUseConfigPath, contents);
			const userConfigCapture = join(root, `headless-${label}-config-capture.json`);
			execFileSync(LAUNCHER, ["--print"], { cwd: businessCwd, env: { ...headlessEnvironment, ROTOM_TEST_CAPTURE: userConfigCapture } });
			assert.equal(JSON.parse(readFileSync(userConfigCapture, "utf8")).computerUseHeadless, undefined, `explicit ${label} user config must stay authoritative without an injected default`);
		}
		writeFileSync(computerUseConfigPath, "{ not json");
		const unreadableConfigCapture = join(root, "headless-unreadable-config-capture.json");
		execFileSync(LAUNCHER, ["--print"], { cwd: businessCwd, env: { ...headlessEnvironment, ROTOM_TEST_CAPTURE: unreadableConfigCapture } });
		assert.equal(JSON.parse(readFileSync(unreadableConfigCapture, "utf8")).computerUseHeadless, "1", "a config the package itself ignores carries no focus intent, so the background default applies");
		rmSync(computerUseConfigPath, { force: true });

		mkdirSync(join(businessCwd, ".pi"), { recursive: true });
		writeFileSync(join(businessCwd, ".pi/computer-use.json"), JSON.stringify({ headless: false }));
		const projectConfigCapture = join(root, "headless-project-config-capture.json");
		execFileSync(LAUNCHER, ["--print"], { cwd: businessCwd, env: { ...headlessEnvironment, ROTOM_TEST_CAPTURE: projectConfigCapture } });
		assert.equal(JSON.parse(readFileSync(projectConfigCapture, "utf8")).computerUseHeadless, undefined, "a project config the package reads must stay authoritative");
		rmSync(join(businessCwd, ".pi"), { recursive: true, force: true });

		const configuredDirectory = join(root, "home/.pi/agent/extensions/subagent");
		mkdirSync(configuredDirectory, { recursive: true });
		writeFileSync(join(configuredDirectory, "config.json"), JSON.stringify({ maxSubagentSpawnsPerSession: 64 }));
		const configCapture = join(root, "config-capture.json");
		const configEnvironment = {
			...process.env,
			HOME: join(root, "home"),
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			ROTOM_NODE: process.execPath,
			ROTOM_TEST_CAPTURE: configCapture,
		};
		delete configEnvironment.PI_SUBAGENT_MAX_SPAWNS_PER_SESSION;
		execFileSync(LAUNCHER, ["--print"], { cwd: businessCwd, env: configEnvironment });
		assert.equal(JSON.parse(readFileSync(configCapture, "utf8")).maxSubagentSpawnsPerSession, undefined, "package user config must remain authoritative when environment is unset");
		const tildeCapture = join(root, "tilde-config-capture.json");
		execFileSync(LAUNCHER, ["--print"], { cwd: businessCwd, env: { ...configEnvironment, PI_CODING_AGENT_DIR: "~/.pi/agent", ROTOM_TEST_CAPTURE: tildeCapture } });
		assert.equal(JSON.parse(readFileSync(tildeCapture, "utf8")).maxSubagentSpawnsPerSession, undefined, "package-supported tilde config paths must preserve the user budget");
		writeFileSync(join(configuredDirectory, "config.json"), JSON.stringify({ maxSubagentSpawnsPerSession: "64" }));
		const invalidConfig = spawnSync(LAUNCHER, ["--version"], { cwd: businessCwd, encoding: "utf8", env: configEnvironment });
		assert.equal(invalidConfig.status, 2);
		assert.match(invalidConfig.stderr, /maxSubagentSpawnsPerSession 必须是非负整数/u);
	} finally {
		rmSync(businessCwd, { recursive: true, force: true });
	}
}));

test("launcher 通过 PATH 符号链接启动时仍记录被调用的入口", () => withFakePi({}, async ({ root }) => {
	// The everyday entry is a symlink in a Node prefix, so the recorded launcher has to survive the
	// link, and must not degrade into the runtime module that exec made argv[1].
	const prefixBin = join(root, "prefix/bin");
	mkdirSync(prefixBin, { recursive: true });
	const linked = join(prefixBin, "rotom");
	symlinkSync(join(AGENT_DIR, "bin/rotom"), linked);
	const capture = join(root, "capture-entry.json");
	execFileSync(linked, ["--print", "hello"], {
		env: { ...process.env, HOME: join(root, "home"), PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, ROTOM_NODE: process.execPath, ROTOM_TEST_CAPTURE: capture },
	});
	const invocation = JSON.parse(readFileSync(capture, "utf8"));
	assert.equal(invocation.launcherPath, realpathSync(LAUNCHER), "a symlinked entry must resolve to the launcher, not to launch-runtime.mjs");
	assert.equal(invocation.productRoot, realpathSync(AGENT_DIR));
}));

test("launcher --trace 前台启动 loopback dashboard，不进入 Pi agent runtime", () => withFakePi({}, async ({ root }) => {
	const businessCwd = mkdtempSync(join(tmpdir(), "rotom-trace-dashboard-"));
	try {
		const env = {
			...process.env,
			HOME: join(root, "home"),
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			ROTOM_NODE: process.execPath,
			ROTOM_TRACE_DASHBOARD_TEST_ONCE: "1",
		};
		const wrapperDirectory = join(root, "trace-wrapper-bin");
		const wrapper = join(wrapperDirectory, "pi");
		mkdirSync(wrapperDirectory, { recursive: true });
		writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(LAUNCHER)} "$@"\n`);
		chmodSync(wrapper, 0o700);
		const launched = spawnSync(wrapper, ["--trace"], { cwd: businessCwd, encoding: "utf8", env });
		assert.equal(launched.status, 0, launched.stderr);
		assert.match(launched.stdout, /Rotom trace dashboard: http:\/\/127\.0\.0\.1:\d+\/#token=/u);
		assert.match(launched.stdout, /Data: .*\.pi\/agent\/sessions/u);
		const combined = spawnSync(wrapper, ["--trace", "extra"], { cwd: businessCwd, encoding: "utf8", env });
		assert.equal(combined.status, 2);
		assert.match(combined.stderr, /--trace 必须单独使用/u);
	} finally {
		rmSync(businessCwd, { recursive: true, force: true });
	}
}));
