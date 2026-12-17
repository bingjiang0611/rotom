import { spawnSync } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyThirdPartyPackageContract } from "./verify-pi-runtime.mjs";
import { helperUpdateCopy as copy } from "./helper-update-copy.mjs";
import { createHelperClient, helperPermissionCopy, permissionSummary, preparePermissions, readPermissions, HELPER_PERMISSION_KINDS } from "./helper-permissions.mjs";

export async function updateHelper(agentDir, args, { verify = verifyThirdPartyPackageContract, run = spawnSync, platform = process.platform } = {}) {
	const automatic = args.length === 2 && args[0] === "update" && args[1] === "--automatic";
	if (!automatic && (args.length !== 1 || args[0] !== "update")) throw new Error(copy.usage);
	if (automatic && platform !== "darwin") return 0;
	await verify(agentDir);
	const root = resolve(agentDir, "extensions/third-party/node_modules/@injaneity/pi-computer-use");
	for (const name of ["scripts/setup-helper.mjs", "scripts/setup-helper-common.mjs", "scripts/setup-helper-signing.mjs", "scripts/setup-helper-release.mjs", "scripts/helper-update.mjs", "scripts/macos-sources.mjs", "src/constants/helper-update.mjs", "src/platform/macos/helper-path.mjs"]) {
		const file = resolve(root, name);
		const info = await lstat(file);
		if (!info.isFile() || info.isSymbolicLink() || await realpath(file) !== file) throw new Error(copy.untrusted);
	}
	const result = run(process.execPath, [resolve(root, "scripts/setup-helper.mjs"), "--update", ...(automatic ? ["--automatic"] : [])], { stdio: automatic ? ["ignore", 2, 2] : "inherit" });
	if (result.error) throw result.error;
	if (result.signal || result.status === null) throw new Error(copy.interrupted);
	return result.status;
}

export async function synchronizeHelper(agentDir, options) {
	const code = await updateHelper(agentDir, ["update", "--automatic"], options);
	if (code !== 0) throw new Error(copy.automaticFailed);
}

/**
 * macOS consent for the installed helper. `--check` is read-only; without it the
 * command removes grants that provably belong to an older signature, registers the
 * current helper, opens the panes that still need a toggle, and waits for the user.
 */
export async function setupHelper(args, {
	platform = process.platform,
	client = platform === "darwin" ? createHelperClient() : undefined,
	output = (line) => process.stdout.write(`${line}\n`),
	timeoutMs = 120_000,
} = {}) {
	const checkOnly = args.length === 2 && args[0] === "setup" && args[1] === "--check";
	if (!checkOnly && (args.length !== 1 || args[0] !== "setup")) throw new Error(copy.usage);
	if (platform !== "darwin") throw new Error(helperPermissionCopy.unsupported);

	if (checkOnly) {
		const current = await readPermissions(client);
		if (!current.installed) {
			output(`Computer Use helper 未运行或未安装（${client.socketPath}）：${permissionSummary(undefined)}`);
			return 1;
		}
		output(`Computer Use 权限：${permissionSummary(current.status)}`);
		return current.missing.length === 0 ? 0 : 1;
	}

	output("检查 Computer Use helper 与系统授权…");
	const result = await preparePermissions(client, {
		timeoutMs,
		report: ({ missing, guided }) => {
			output("已清理失效的授权记录，并打开需要操作的系统设置页面：");
			for (const kind of missing) output(`  - ${helperPermissionCopy.paneHint(kind)}`);
			if (guided) output(helperPermissionCopy.guided);
			output(`等待你在系统设置里打开开关（最多 ${Math.round(timeoutMs / 1000)} 秒）…`);
		},
	});
	if (result.unreachable) {
		output(helperPermissionCopy.unreachable(result.unreachable));
		return 1;
	}
	output(`Computer Use 权限：${permissionSummary(result.status)}`);
	if (result.ready) {
		output(helperPermissionCopy.granted);
		return 0;
	}
	output(helperPermissionCopy.stillMissing(result.missing ?? HELPER_PERMISSION_KINDS));
	return 1;
}

if (process.argv[1] && await realpath(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const run = args[0] === "setup" ? () => setupHelper(args) : () => updateHelper(resolve(import.meta.dirname, ".."), args);
	run()
		.then(code => { process.exitCode = code; })
		.catch(error => { console.error(error.message); process.exitCode = 1; });
}