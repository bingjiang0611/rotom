import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { verifyPiRuntime, verifyThirdPartyPackageContract } from "./verify-pi-runtime.mjs";

import { AGENT_DIR, resourceDeclarations, withFakePi } from "./verify-pi-runtime-fixtures.mjs";
import "./verify-pi-launcher-bootstrap.mjs";
import "./verify-pi-launcher-environment.mjs";
import "./verify-pi-launcher-arguments.mjs";

test("精确 package identity、semver、bin、public exports 和 capability 通过本地 gate", () => withFakePi({}, async ({ executable }) => {
	const result = await verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() });
	assert.equal(result.version, "0.84.3");
	assert.match(result.executable, /dist\/cli\.js$/u);
}));

test("拒绝低于产品要求的 Node runtime", () => withFakePi({}, async ({ executable }) => {
	await assert.rejects(
		verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations(), nodeVersion: "23.5.9" }),
		/Node runtime .*要求 >=24\.0\.0/,
	);
}));

test("显式 Pi runtime 入口必须是 package 内的普通文件", () => withFakePi({}, async ({ executable, packageRoot, root }) => {
	const outside = join(root, "outside-runtime.js");
	writeFileSync(outside, "export {};");
	await assert.rejects(
		verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations(), runtimeEntry: outside }),
		/Pi runtime 入口 不在已验证 package 根目录内/u,
	);
	const symlink = join(packageRoot, "dist/runtime-link.js");
	symlinkSync("index.js", symlink);
	await assert.rejects(
		verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations(), runtimeEntry: symlink }),
		/Pi runtime 入口缺失、不是普通文件或为 symlink/u,
	);
}));

test("四个第三方运行时 package/lock/installed identity 与直接依赖列表精确固定", async () => {
	await verifyThirdPartyPackageContract(AGENT_DIR);
	const root = mkdtempSync(join(tmpdir(), "rotom-third-party-contract-"));
	try {
		mkdirSync(join(root, "extensions"), { recursive: true });
		cpSync(join(AGENT_DIR, "extensions/third-party"), join(root, "extensions/third-party"), { recursive: true });
		const packagePath = resolve(root, "extensions/third-party/package.json");
		const originalPackageJson = JSON.parse(readFileSync(packagePath, "utf8"));
		const packageJson = structuredClone(originalPackageJson);
		packageJson.dependencies["pi-subagents"] = "^0.52.1";
		writeFileSync(packagePath, JSON.stringify(packageJson));
		await assert.rejects(verifyThirdPartyPackageContract(root), /必须精确依赖/u);

		const lockPath = resolve(root, "extensions/third-party/package-lock.json");
		const lock = JSON.parse(readFileSync(lockPath, "utf8"));
		originalPackageJson.dependencies["pi-background-tasks"] = "2.4.2";
		lock.packages[""].dependencies["pi-background-tasks"] = "2.4.2";
		writeFileSync(packagePath, JSON.stringify(originalPackageJson));
		writeFileSync(lockPath, JSON.stringify(lock));
		await assert.rejects(verifyThirdPartyPackageContract(root), /direct package 列表必须精确匹配/u);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

for (const version of ["0.84.1", "0.85.0", "1.0.0-next.1"]) {
	test(`版本 ${version} 只要公开 capability 兼容即可通过`, () => withFakePi({ version }, async ({ executable }) => {
		const result = await verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() });
		assert.equal(result.version, version);
	}));
}

test("拒绝无法解析版本、错误 package 与缺失公开能力", async (t) => {
	await t.test("无法解析版本", () => withFakePi({ version: "latest" }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /无法解析 Pi package 版本/);
	}));
	await t.test("无法解析 package.json", () => withFakePi({ invalidJson: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /无法解析 Pi package.json/);
	}));
	await t.test("错误 package", () => withFakePi({ name: "malicious-pi" }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /identity 不匹配/);
	}));
	await t.test("公开入口缺 defineTool", () => withFakePi({ missingDefineTool: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /缺少关键能力：defineTool/);
	}));
	await t.test("公开入口 defineTool 类型不兼容", () => withFakePi({ invalidDefineToolType: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /关键能力类型不兼容：defineTool/);
	}));
	await t.test("公开入口缺 createBashToolDefinition", () => withFakePi({ missingCreateBashTool: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /缺少关键能力：createBashToolDefinition/);
	}));
	await t.test("公开入口 createBashToolDefinition 类型不兼容", () => withFakePi({ invalidCreateBashToolType: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /关键能力类型不兼容：createBashToolDefinition/);
	}));
	await t.test("公开入口缺 createCodemodeExtension", () => withFakePi({ missingCodemode: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /缺少关键能力：createCodemodeExtension/);
	}));
	await t.test("公开入口缺 createAgentSession", () => withFakePi({ missingCreateAgentSession: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /缺少关键能力：createAgentSession/);
	}));
	await t.test("公开 loader 缺少关键方法", () => withFakePi({ invalidLoaderShape: true }, async ({ executable }) => {
		await assert.rejects(verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations() }), /关键方法不兼容：DefaultResourceLoader\.prototype\.reload/);
	}));
});

test("资源缺失或 launcher 声明漂移时 fail closed", () => withFakePi({}, async ({ executable }) => {
	await assert.rejects(
		verifyPiRuntime({ executable, agentDir: AGENT_DIR, resourceDeclarations: resourceDeclarations().slice(1) }),
		/显式资源.*不一致/,
	);
	const emptyAgent = mkdtempSync(join(tmpdir(), "rotom-empty-"));
	try {
		await assert.rejects(
			verifyPiRuntime({ executable, agentDir: emptyAgent, resourceDeclarations: resourceDeclarations(emptyAgent) }),
			/缺少运行时资源/,
		);
	} finally {
		rmSync(emptyAgent, { recursive: true, force: true });
	}
}));

test("required runtime resources reject internal and external symlink targets", () => withFakePi({}, async ({ executable }) => {
	const parent = mkdtempSync(join(tmpdir(), "rotom-resource-symlink-"));
	const agentDir = join(parent, "rotom");
	// evals may contain gigabytes of local state; it is not part of the product fixture.
	cpSync(AGENT_DIR, agentDir, { recursive: true, filter: (path) => path !== join(AGENT_DIR, "evals") });
	const resource = join(agentDir, "extensions/third-party/subagent/policy.ts");
	const original = readFileSync(resource, "utf8");
	try {
		rmSync(resource);
		const internalTarget = join(agentDir, "extensions/third-party/subagent/policy-target.ts");
		writeFileSync(internalTarget, original);
		symlinkSync("policy-target.ts", resource);
		await assert.rejects(
			verifyPiRuntime({ executable, agentDir, resourceDeclarations: resourceDeclarations(agentDir) }),
			/symlink/u,
		);

		rmSync(resource);
		const externalTarget = join(parent, "outside.ts");
		writeFileSync(externalTarget, original);
		symlinkSync(externalTarget, resource);
		await assert.rejects(
			verifyPiRuntime({ executable, agentDir, resourceDeclarations: resourceDeclarations(agentDir) }),
			/symlink/u,
		);

		rmSync(resource);
		writeFileSync(resource, original);
		const chromeDirectory = join(agentDir, "extensions/browser/chrome-extension");
		const chromeTarget = join(agentDir, "extensions/browser/chrome-extension-target");
		cpSync(chromeDirectory, chromeTarget, { recursive: true });
		rmSync(chromeDirectory, { recursive: true });
		symlinkSync("chrome-extension-target", chromeDirectory, "dir");
		await assert.rejects(
			verifyPiRuntime({ executable, agentDir, resourceDeclarations: resourceDeclarations(agentDir) }),
			/symlink|canonical 漂移/u,
		);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
}));

test("resource verifier 与 launcher bootstrap 均 fail closed", () => withFakePi({}, async ({ executable, root }) => {
	const parent = mkdtempSync(join(tmpdir(), "rotom-resource-bootstrap-"));
	const agentDir = join(parent, "rotom");
	const thirdPartyEntry = join(agentDir, "extensions/third-party/node_modules/pi-subagents/index.ts");
	cpSync(AGENT_DIR, agentDir, { recursive: true, filter: (path) => path !== join(AGENT_DIR, "evals") });
	rmSync(thirdPartyEntry);
	try {
		await assert.rejects(
			verifyPiRuntime({ executable, agentDir, resourceDeclarations: resourceDeclarations(agentDir) }),
			/pi-subagents\/index\.ts/u,
		);
		const launchVersion = () => spawnSync(join(agentDir, "bin/rotom-launcher"), ["--version"], {
			cwd: parent,
			encoding: "utf8",
			env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, ROTOM_NODE: process.execPath },
		});
		const missingResource = launchVersion();
		assert.notEqual(missingResource.status, 0);
		assert.match(missingResource.stderr, /缺少运行时资源.*pi-subagents\/index\.ts/u);
		cpSync(join(AGENT_DIR, "extensions/third-party/node_modules/pi-subagents/index.ts"), thirdPartyEntry);

		for (const relativePath of ["runtime/launch-runtime.mjs", "runtime/verify-pi-runtime.mjs", "runtime/product-config.mjs"]) {
			const bootstrap = join(agentDir, relativePath);
			const target = `${bootstrap}.target`;
			writeFileSync(target, readFileSync(bootstrap, "utf8"));
			rmSync(bootstrap);
			symlinkSync(target, bootstrap);
			const symlinkedBootstrap = launchVersion();
			assert.notEqual(symlinkedBootstrap.status, 0);
			assert.match(symlinkedBootstrap.stderr, /缺少可信 bootstrap 资源/u);
			rmSync(bootstrap);
			cpSync(target, bootstrap);
			rmSync(target);
		}
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
}));
