import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createHelperClient,
	helperPermissionCopy,
	permissionKindLabel,
	permissionSummary,
	preparePermissions,
	readPermissions,
} from "../../../runtime/helper-permissions.mjs";

// macOS records the helper's consent against its signature, so replacing the helper
// (every product update that ships a new binary) invalidates the grants. The failure
// is silent and the toggles still read as on, which is exactly the state a user
// cannot debug by hand — these two surfaces exist to make it one command.
type Client = ReturnType<typeof createHelperClient>;

const CHECK_FLAG = "--check";

interface SetupDependencies {
	client?: Client;
	/** How long the interactive command waits for the user to flip the toggles. */
	timeoutMs?: number;
	platform?: NodeJS.Platform;
}

export function registerComputerSetupCommand(pi: ExtensionAPI, dependencies: SetupDependencies = {}): void {
	pi.registerCommand("computer-setup", {
		description: "核对或修复 macOS 的 Computer Use 授权（辅助功能、屏幕录制）",
		getArgumentCompletions(prefix: string) {
			if (/\s/u.test(prefix) || !CHECK_FLAG.startsWith(prefix)) return null;
			return [{ value: CHECK_FLAG, label: CHECK_FLAG, description: "只读核对，不修改授权、不打开页面" }];
		},
		async handler(args: string, ctx) {
			const platform = dependencies.platform ?? process.platform;
			if (platform !== "darwin") {
				ctx.ui.notify(helperPermissionCopy.unsupported, "warning");
				return;
			}
			const client = dependencies.client ?? createHelperClient();
			if (args.trim() === CHECK_FLAG) {
				const current = await readPermissions(client);
				if (!current.installed) {
					ctx.ui.notify(helperPermissionCopy.unreachable(client.socketPath), "warning");
					return;
				}
				ctx.ui.notify(
					`Computer Use 权限：${permissionSummary(current.status)}`,
					current.missing.length === 0 ? "info" : "warning",
				);
				return;
			}
			if (!ctx.hasUI) throw new Error("computer-setup 需要交互界面；在终端里运行 rotom helper setup 完成同一件事。");

			const result = await preparePermissions(client, {
				timeoutMs: dependencies.timeoutMs ?? 120_000,
				report: ({ missing, guided }: { missing: string[]; guided?: boolean }) => {
					ctx.ui.notify([
						"已清理失效的授权记录，并打开需要操作的系统设置页面：",
						...missing.map((kind) => `  - ${helperPermissionCopy.paneHint(kind)}`),
						...(guided ? [helperPermissionCopy.guided] : []),
						`打开 ${helperPermissionCopy.helperLabel} 的开关即可，剩下的我这边会自动核对。`,
					].join("\n"), "info");
				},
			});
			if (result.unreachable) ctx.ui.notify(helperPermissionCopy.unreachable(result.unreachable), "warning");
			else if (result.ready) ctx.ui.notify(helperPermissionCopy.granted, "info");
			else ctx.ui.notify(helperPermissionCopy.stillMissing(result.missing ?? []), "warning");
		},
	});
}

/**
 * One session-start warning when an installed helper exists but cannot use the
 * desktop. Silent when the helper is absent: a machine that never opted into
 * Computer Use must not be nagged, and the check stays read-only.
 */
export function registerComputerSetupNudge(pi: ExtensionAPI, dependencies: SetupDependencies = {}): void {
	let announced = false;
	pi.on("session_start", async (_event, ctx) => {
		const platform = dependencies.platform ?? process.platform;
		if (announced || platform !== "darwin" || !ctx.hasUI) return;
		let current;
		try {
			current = await readPermissions(dependencies.client ?? createHelperClient());
		} catch {
			return;
		}
		if (!current.installed || current.missing.length === 0) return;
		announced = true;
		const missing = current.missing.map(permissionKindLabel).join("、");
		ctx.ui.notify(`Computer Use 缺少系统授权（${missing}）：运行 /computer-setup 会自动清理失效记录、打开系统设置并核对结果。`, "warning");
	});
}