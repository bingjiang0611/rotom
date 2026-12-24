import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { access, constants as fsConstants, unlink } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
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

export interface CuaDriverReadiness {
	status: "not_detected" | "ready" | "permissions_missing" | "unavailable";
	binaryPath?: string;
	detail?: string;
}

interface SetupDependencies {
	client?: Client;
	/** How long the interactive command waits for the user to flip the toggles. */
	timeoutMs?: number;
	platform?: NodeJS.Platform;
	/** Read-only CuaDriver.app readiness probe; injectable for tests. */
	cuaDriverStatus?: () => Promise<CuaDriverReadiness>;
}

const CHECK_FLAG = "--check";

function cuaDriverStatusLine(status: CuaDriverReadiness): string {
	switch (status.status) {
		case "not_detected":
			return "CuaDriver.app：未检测到（使用 Swift helper）";
		case "ready":
			return `CuaDriver.app：已检测到且授权就绪（${status.binaryPath ?? "cua-driver"}）`;
		case "permissions_missing":
			return "CuaDriver.app：已检测到但缺少辅助功能或屏幕录制授权；默认 auto 会回退 Swift helper";
		default:
			return `CuaDriver.app：已检测到但只读授权检查失败${status.detail ? `（${status.detail}）` : ""}`;
	}
}

const CUA_DRIVER_APP_CANDIDATES = [
	"/Applications/CuaDriver.app/Contents/MacOS/cua-driver",
	path.join("Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
];

async function findCuaDriverExecutable(): Promise<string | undefined> {
	const isExecutable = async (candidate: string) => {
		try {
			await access(candidate, fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	const override = process.env.PI_COMPUTER_USE_CUA_DRIVER?.trim();
	if (override) {
		const resolved = path.resolve(override);
		return (await isExecutable(resolved)) ? resolved : undefined;
	}
	for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
		const candidate = path.join(directory, "cua-driver");
		if (await isExecutable(candidate)) return candidate;
	}
	const home = process.env.HOME?.trim() || homedir();
	for (const candidate of CUA_DRIVER_APP_CANDIDATES) {
		const resolved = path.isAbsolute(candidate) ? candidate : path.join(home, candidate);
		if (await isExecutable(resolved)) return resolved;
	}
	return undefined;
}

export function isReadinessLine(text: string, socketPath: string): boolean {
	return text.split(/\r?\n/u).some((line) => {
		const trimmed = line.trim();
		return trimmed.endsWith(`listening on ${socketPath}`) && !/\b(?:not|failed|error)\b/iu.test(trimmed);
	});
}

export function probeCuaDriverPermissions(binaryPath: string, socketPath: string, timeoutMs: number): Promise<{ accessibility: boolean; screenRecording: boolean }> {
	return new Promise((resolve, reject) => {
		const child = spawn(binaryPath, ["serve", "--no-overlay", "--no-permissions-gate", "--socket", socketPath], { stdio: ["ignore", "ignore", "pipe"] });
		let stderrTail = "";
		let stderrBuffer = "";
		let settled = false;
		let exited = false;
		let socket: net.Socket | undefined;
		const terminateChild = (): Promise<void> => new Promise((done) => {
			if (exited) {
				done();
				return;
			}
			let finished = false;
			const finish = () => {
				if (finished) return;
				finished = true;
				clearTimeout(killTimer);
				clearTimeout(hardTimer);
				child.removeListener("exit", finish);
				done();
			};
			let hardTimer: ReturnType<typeof setTimeout> | undefined;
			const killTimer = setTimeout(() => {
				try { child.kill("SIGKILL"); } catch { /* already gone */ }
				hardTimer = setTimeout(finish, 500);
				hardTimer.unref?.();
			}, 1_000);
			killTimer.unref?.();
			child.once("exit", finish);
			try { child.kill("SIGTERM"); } catch { finish(); }
		});
		const finish = (error?: Error, value?: { accessibility: boolean; screenRecording: boolean }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { socket?.destroy(); } catch { /* already gone */ }
			void terminateChild().then(() => {
				if (error) reject(error);
				else resolve(value!);
			});
		};
		const timer = setTimeout(() => finish(new Error(`cua-driver did not answer within ${timeoutMs}ms: ${stderrTail.trim()}`)), timeoutMs);
		const request = () => {
			socket = net.createConnection(socketPath);
			let buffer = "";
			socket.setEncoding("utf8");
			socket.on("connect", () => {
				socket?.write(`${JSON.stringify({ method: "call", name: "check_permissions", args: { prompt: false } })}\n`);
			});
			socket.on("data", (chunk: string) => {
				buffer += chunk;
				const newline = buffer.indexOf("\n");
				if (newline < 0) return;
				try {
					const response = JSON.parse(buffer.slice(0, newline));
					const sc = response?.result?.structuredContent ?? {};
					if (response?.ok !== true) throw new Error(String(response?.error ?? "check_permissions failed"));
					finish(undefined, { accessibility: sc.accessibility === true, screenRecording: sc.screen_recording === true });
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)));
				}
			});
			socket.on("error", (error) => finish(error));
		};
		child.on("error", (error) => finish(error));
		child.on("exit", () => { exited = true; });
		child.stderr?.on("data", (chunk) => {
			const text = String(chunk);
			stderrTail = `${stderrTail}${text}`.slice(-1_000);
			stderrBuffer = `${stderrBuffer}${text}`.slice(-4_000);
			if (!socket && isReadinessLine(stderrBuffer, socketPath)) request();
		});
		child.on("exit", (code, signal) => {
			if (!settled) finish(new Error(`cua-driver exited during readiness check (${code ?? signal ?? "unknown"}): ${stderrTail.trim()}`));
		});
	});
}

/** Read-only probe: no downloads, no system dialogs, private socket only. */
export async function inspectCuaDriverReadiness(): Promise<CuaDriverReadiness> {
	const binaryPath = await findCuaDriverExecutable();
	if (!binaryPath) return { status: "not_detected" };
	const socketPath = path.join(tmpdir(), `rotom-cua-setup-${process.pid}-${Date.now().toString(36)}.sock`);
	try {
		await unlink(socketPath).catch(() => undefined);
		const permissions = await probeCuaDriverPermissions(binaryPath, socketPath, 5_000);
		return {
			status: permissions.accessibility && permissions.screenRecording ? "ready" : "permissions_missing",
			binaryPath,
		};
	} catch (error) {
		return { status: "unavailable", binaryPath, detail: error instanceof Error ? error.message : String(error) };
	} finally {
		await unlink(socketPath).catch(() => undefined);
	}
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
				const cua = await (dependencies.cuaDriverStatus ?? inspectCuaDriverReadiness)();
				ctx.ui.notify(
					`Computer Use 权限：${permissionSummary(current.status)}\n${cuaDriverStatusLine(cua)}`,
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