import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RESOURCE_DESCRIPTORS_V1 } from "./product-config.mjs";

const REPOSITORY = resolve(import.meta.dirname, "../..");
const AGENT_DIR = resolve(REPOSITORY, "rotom");
const LAUNCHER = resolve(AGENT_DIR, "bin/rotom-launcher");
const PRODUCT_VERSION = JSON.parse(readFileSync(join(AGENT_DIR, "package.json"), "utf8")).version;

function resourceDeclarations(agentDir = AGENT_DIR) {
	return RESOURCE_DESCRIPTORS_V1.map((resource) => `${resource.kind}:${resolve(agentDir, resource.path)}`);
}

function fakePi(options = {}) {
	const root = mkdtempSync(join(tmpdir(), "rotom-fake-pi-"));
	const packageRoot = join(root, "lib/node_modules/fake-pi");
	const dist = join(packageRoot, "dist");
	const bin = join(root, "bin");
	mkdirSync(dist, { recursive: true });
	mkdirSync(bin, { recursive: true });
	const name = options.name ?? "@earendil-works/pi-coding-agent";
	const version = options.version ?? "0.84.3";
	const exportsObject = { ".": { import: "./dist/index.js" } };
	const packageJson = options.invalidJson
		? "{not-json"
		: JSON.stringify({ name, version, type: "module", bin: { pi: "dist/cli.js" }, exports: exportsObject });
	writeFileSync(join(packageRoot, "package.json"), packageJson);
	writeFileSync(join(dist, "index.js"), [
		`export const VERSION = ${JSON.stringify(options.publicVersion ?? version)};`,
		"const importedProductVersion = process.env.ROTOM_PRODUCT_VERSION;",
		"export async function main(_args, options) { process.env.ROTOM_TEST_IMPORTED_PRODUCT_VERSION = importedProductVersion ?? ''; process.env.ROTOM_TEST_LAUNCHER_ARG_COUNT = String(options?.launcherArgCount); await import('./cli.js'); }",
		options.invalidLoaderShape
			? "export class DefaultResourceLoader {}"
			: "export class DefaultResourceLoader { reload() {} getExtensions() {} getSkills() {} }",
		"export class SettingsManager { static create() {} }",
		"export class SessionManager { static inMemory() {} }",
		"export class ModelRuntime { static create() {} }",
		options.missingCreateAgentSession ? "" : "export async function createAgentSession() {}",
		options.missingCodemode ? "" : "export function createCodemodeExtension() {}",
		options.missingDefineTool
			? ""
			: options.invalidDefineToolType
				? "export const defineTool = 42;"
				: "export function defineTool(value) { return value; }",
		options.missingCreateBashTool ? "" : options.invalidCreateBashToolType ? "export const createBashToolDefinition = 42;" : "export function createBashToolDefinition() {}",
	].join("\n"));
	writeFileSync(join(dist, "cli.js"), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
${options.emitWarning ? 'process.emitWarning("fixture warning", { code: "ROTOM_TEST_WARNING" });' : ""}
writeFileSync(process.env.ROTOM_TEST_CAPTURE, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), nodeExecutable: process.execPath, nodeVersion: process.versions.node, verifiedPiExecutable: process.env.ROTOM_VERIFIED_PI_EXECUTABLE, verifiedPiVersion: process.env.ROTOM_VERIFIED_PI_VERSION, productVersion: process.env.ROTOM_PRODUCT_VERSION, launcherPath: process.env.ROTOM_LAUNCHER_PATH, productRoot: process.env.ROTOM_PRODUCT_ROOT, importedProductVersion: process.env.ROTOM_TEST_IMPORTED_PRODUCT_VERSION, launcherArgCount: process.env.ROTOM_TEST_LAUNCHER_ARG_COUNT, maxSubagentSpawnsPerSession: process.env.PI_SUBAGENT_MAX_SPAWNS_PER_SESSION, cacheRetention: process.env.PI_CACHE_RETENTION, deferredDefaultSurface: process.env.ROTOM_DEFERRED_DEFAULT_SURFACE, computerUseHeadless: process.env.PI_COMPUTER_USE_HEADLESS, executionScope: process.env.PI_SUBAGENTS_EXECUTION_SCOPE, subagentTempRoot: process.env.PI_SUBAGENTS_TEMP_ROOT, subagentQoderExtension: process.env.ROTOM_SUBAGENT_QODER_EXTENSION, subagentBrowserExtension: process.env.ROTOM_SUBAGENT_BROWSER_EXTENSION }));
`);
	chmodSync(join(dist, "cli.js"), 0o700);
	symlinkSync("../lib/node_modules/fake-pi/dist/cli.js", join(bin, "pi"));
	return { root, packageRoot, executable: join(bin, "pi") };
}

function installRejectingLowNode(root) {
	const executable = join(root, "bin/node");
	writeFileSync(executable, `#!/bin/sh
if [ "$1" = "-e" ]; then
	exec ${JSON.stringify(process.execPath)} "$@"
fi
echo "rotom: Node runtime 22.23.1 不受支持；要求 >=24.0.0" >&2
exit 1
`);
	chmodSync(executable, 0o700);
	return executable;
}

function installHerdrPiExtension(home, version = "8") {
	const extension = join(home, ".pi/agent/extensions/herdr-agent-state.ts");
	mkdirSync(join(home, ".pi/agent/extensions"), { recursive: true });
	writeFileSync(extension, `// installed by herdr
// managed by herdr; reinstalling or updating the integration overwrites this file.
// add custom hooks/plugins beside this file instead of editing it.
// HERDR_INTEGRATION_ID=pi
// HERDR_INTEGRATION_VERSION=${version}
export default function () {}
`);
	return extension;
}

async function withFakePi(options, run) {
	const fake = fakePi(options);
	const previousPi = process.env.ROTOM_PI;
	process.env.ROTOM_PI = fake.executable;
	try {
		await run(fake);
	} finally {
		if (previousPi === undefined) delete process.env.ROTOM_PI;
		else process.env.ROTOM_PI = previousPi;
		rmSync(fake.root, { recursive: true, force: true });
	}
}

export { AGENT_DIR, LAUNCHER, PRODUCT_VERSION, resourceDeclarations, installRejectingLowNode, installHerdrPiExtension, withFakePi };
