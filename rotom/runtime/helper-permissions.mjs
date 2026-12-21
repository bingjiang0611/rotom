// macOS consent for the Computer Use helper, driven from one place so the CLI
// (`rotom helper setup`) and the session command (`/computer-setup`) cannot drift.
//
// Why this exists: the helper app is ad-hoc signed, and macOS binds its TCC rows
// to that signature. Every helper replacement is therefore a new code identity;
// the rows left behind then block every later request with "Failed to match
// existing code requirement", so a toggle can read as on while every request is
// denied. Those rows are not repairable from outside, so the only reliable
// recovery is: prove no grant covers this binary, remove the rows, register the
// current binary, and let the user flip toggles in panes that already list it.
//
// What this module never does: grant permission itself (only the user can), kill a
// helper process, or reset a grant that could still be valid.
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** The two TCC services the helper needs, in the order the panes are opened. */
export const HELPER_PERMISSION_KINDS = Object.freeze(["accessibility", "screenRecording"]);

const KIND_LABEL = Object.freeze({ accessibility: "辅助功能", screenRecording: "屏幕录制" });

/** User-facing name of one permission kind; one spelling for CLI, command and notify. */
export function permissionKindLabel(kind) {
	return KIND_LABEL[kind] ?? kind;
}
/** `tccutil` service names, which differ from the helper's own status keys. */
const TCC_SERVICE = Object.freeze({ accessibility: "Accessibility", screenRecording: "ScreenCapture" });

// Mirrors @injaneity/pi-computer-use (src/platform/macos/helper-path.mjs). Kept as
// literals so a missing or broken vendored tree degrades to a clear error instead of
// breaking every rotom startup, which imports this module.
const HELPER_APP_NAME = "pi-computer-use.app";

// System Settings lists the bundle filename, not CFBundleDisplayName, even after the
// helper carries a display name. The panes show this exact name on macOS 27.
const HELPER_LABEL = "pi-computer-use";

export const helperPermissionCopy = {
	helperLabel: HELPER_LABEL,
	unsupported: "Computer Use 权限设置只在 macOS 上可用。",
	unreachable: (socketPath) => `Computer Use helper 没有响应（socket: ${socketPath}）。先运行 rotom helper update 安装或修复 helper，这里不会停止任何进程。`,
	staleProcess: "旧的 Computer Use helper 收到退出请求后没有停下（旧版本不实现退出）。先退出正在使用它的会话或重启 Mac，再运行一次；这里不会强杀进程。",
	stillMissing: (kinds) => `仍缺少授权：${kinds.map(permissionKindLabel).join("、")}。在已打开的系统设置页面里打开 ${HELPER_LABEL} 的开关后，运行 rotom helper setup --check 核对。`,
	granted: "Computer Use 权限已就绪。",
	paneHint: (kind) => kind === "accessibility"
		? `隐私与安全性 → 辅助功能：打开 ${HELPER_LABEL}`
		: `隐私与安全性 → 屏幕录制：打开 ${HELPER_LABEL}`,
	guided: "系统设置旁边的引导面板会标出当前这一步；授权一项后自动切到下一项的页面。",
};

/** Transport failure: the helper is not listening, died, or was blocked at launch. */
export const HELPER_UNREACHABLE = "helper_unreachable";

export function helperUnreachableError(socketPath, cause) {
	const error = new Error(helperPermissionCopy.unreachable(socketPath), cause ? { cause } : undefined);
	error.code = HELPER_UNREACHABLE;
	error.socketPath = socketPath;
	return error;
}

/** The one question every caller asks about a failure: can this machine reach the helper? */
export function isHelperUnreachable(error) {
	return error?.code === HELPER_UNREACHABLE;
}

/** One RPC round trip; the helper answers one JSON line per request. */
export function helperRequest(socketPath, cmd, args = {}, { timeoutMs = 1_000, connectImpl = connect } = {}) {
	return new Promise((resolve, reject) => {
		const id = `rotom-${cmd}-${process.pid}-${Date.now().toString(36)}`;
		const socket = connectImpl(socketPath);
		let buffer = "";
		let settled = false;
		const finish = (error, result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			if (error) reject(error);
			else resolve(result);
		};
		const timer = setTimeout(() => finish(new Error(`Computer Use helper ${cmd} 超时（${timeoutMs}ms）`)), timeoutMs);
		timer.unref?.();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ id, cmd, ...args })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			let parsed;
			try {
				parsed = JSON.parse(buffer.slice(0, newline));
			} catch {
				finish(new Error(`Computer Use helper ${cmd} 返回了无效 JSON`));
				return;
			}
			if (parsed?.ok !== true) {
				finish(new Error(parsed?.error?.message ?? `Computer Use helper ${cmd} 失败`));
				return;
			}
			finish(undefined, parsed.result);
		});
		// Every socket-level failure means the same thing to the caller: nothing is
		// listening on this path. Helper-reported errors keep their own message.
		socket.on("error", (error) => finish(helperUnreachableError(socketPath, error)));
		socket.on("close", () => finish(helperUnreachableError(socketPath)));
	});
}

/** The helper's own overrides and defaults, resolved once per call. */
export function helperLocations(env = process.env) {
	const home = env.HOME?.trim() || homedir();
	const explicitApp = env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim();
	return {
		explicitAppPath: explicitApp || undefined,
		systemAppPath: join("/Applications", HELPER_APP_NAME),
		userAppPath: join(home, "Applications", HELPER_APP_NAME),
		socketPath: env.PI_CU_SOCKET_PATH?.trim() || join(home, "Library", "Caches", "pi-computer-use", "bridge.sock"),
	};
}

function defaultExec(file, args) {
	const result = spawnSync(file, args, { encoding: "utf8", timeout: 20_000 });
	if (result.error) throw result.error;
	return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? ""), status: result.status };
}

function missingKinds(status) {
	return HELPER_PERMISSION_KINDS.filter((kind) => status?.[kind] !== true);
}

function allGranted(status) {
	return missingKinds(status).length === 0;
}

/**
 * Socket/process surface for one installed helper. Every side effect is a discrete
 * method, so tests assert the exact sequence without touching a real machine.
 */
export function createHelperClient(options = {}) {
	const locations = options.locations ?? helperLocations(options.env ?? process.env);
	const exec = options.exec ?? defaultExec;
	const sleep = options.sleep ?? delay;
	const connectImpl = options.connectImpl ?? connect;
	const socketPath = options.socketPath ?? locations.socketPath;
	let installedAppPath;

	const request = (cmd, args = {}, timeoutMs = 1_000) => helperRequest(socketPath, cmd, args, { timeoutMs, connectImpl });
	const exists = (path) => {
		try {
			return exec("/bin/test", ["-d", path]).status === 0;
		} catch {
			return false;
		}
	};
	// `open` must name the resolved bundle: a legacy system-wide copy with the same
	// bundle id would otherwise win LaunchServices resolution.
	const appPath = () => {
		if (installedAppPath) return installedAppPath;
		installedAppPath = options.appPath
			?? locations.explicitAppPath
			?? (exists(locations.systemAppPath) ? locations.systemAppPath : locations.userAppPath);
		return installedAppPath;
	};
	const running = async () => {
		try {
			await request("diagnostics", {}, 500);
			return true;
		} catch {
			return false;
		}
	};
	const launch = async () => {
		exec("/usr/bin/open", ["-n", "-g", appPath(), "--args", "serve", "--socket", socketPath]);
		for (let attempt = 0; attempt < 40; attempt += 1) {
			if (await running()) return;
			await sleep(100);
		}
		throw helperUnreachableError(socketPath);
	};

	return {
		socketPath,
		appPath,
		request,
		running,
		launch,
		async status() {
			const result = await request("checkPermissions", {}, 5_000);
			return {
				accessibility: result?.accessibility === true,
				screenRecording: result?.screenRecording === true,
				pid: typeof result?.source?.pid === "number" ? result.source.pid : undefined,
			};
		},
		/** A new process is the only way a stale "denied" answer is re-read. */
		async restart() {
			await request("shutdown", {}, 2_000).catch(() => undefined);
			for (let attempt = 0; attempt < 25; attempt += 1) {
				if (!(await running())) return launch();
				await sleep(100);
			}
			throw new Error(helperPermissionCopy.staleProcess);
		},
		async register(kind) {
			await request("registerPermissions", kind ? { kind } : {}, 15_000);
		},
		async openPane(kind) {
			await request("openPermissionPane", { kind }, 5_000);
		},
		/** Draw or refresh the step panel beside System Settings; a helper built before it rejects the command. */
		async guide(guideId, steps) {
			await request("permissionGuide", { action: "show", guideId, steps }, 2_000);
		},
		async hideGuide(guideId) {
			await request("permissionGuide", { action: "hide", guideId }, 2_000);
		},
		/** The bundle id macOS files grants under; read from the install, never guessed. */
		async bundleId() {
			const plist = join(appPath(), "Contents", "Info.plist");
			const result = exec("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist]);
			const value = String(result.stdout ?? "").trim();
			if (result.status !== 0 || !value) throw new Error(`无法读取 helper 的 bundle id：${plist}`);
			return value;
		},
		/** Remove TCC rows only after the caller proved no grant matches this binary. */
		async resetGrants(kinds) {
			const bundleId = await this.bundleId();
			for (const kind of kinds) {
				const service = TCC_SERVICE[kind];
				if (!service) throw new Error(`未知的权限类型：${kind}`);
				const result = exec("/usr/bin/tccutil", ["reset", service, bundleId]);
				if (result.status !== 0) throw new Error(`tccutil reset ${service} 失败：${String(result.stderr ?? "").trim() || `exit ${result.status}`}`);
			}
			return bundleId;
		},
	};
}

/** What the panel shows for each kind: the first one still missing is the step to act on. */
export function guideSteps(kinds, missing) {
	const current = kinds.find((kind) => missing.includes(kind));
	return kinds.map((kind) => ({ kind, state: !missing.includes(kind) ? "granted" : kind === current ? "current" : "pending" }));
}

/**
 * The step panel for one waiting run, or undefined when this helper cannot draw it.
 * The helper only renders: every poll re-sends the full state, which also tells the
 * helper this run is still alive (it removes a panel nobody refreshes).
 */
async function startGuide(client, kinds) {
	if (typeof client.guide !== "function") return undefined;
	const guideId = `setup-${process.pid}-${Date.now().toString(36)}`;
	try {
		await client.guide(guideId, guideSteps(kinds, kinds));
	} catch {
		return undefined;
	}
	let current = kinds[0];
	return {
		/** Redraw for the latest status and move System Settings to the next missing pane. */
		async advance(missing) {
			// A helper that is mid-relaunch misses one refresh; the next poll redraws it.
			await client.guide(guideId, guideSteps(kinds, missing)).catch(() => undefined);
			const next = kinds.find((kind) => missing.includes(kind));
			if (next === undefined || next === current) return;
			current = next;
			// Register the kind when its step becomes current so the later system
			// prompt cannot hijack the pane opened for an earlier step.
			await client.register(next);
			await client.openPane(next);
		},
		async close() {
			await client.hideGuide?.(guideId).catch(() => undefined);
		},
	};
}

/**
 * Reach a state where the user only has to flip toggles that already list the
 * current helper. `timeoutMs` 0 returns right after opening the panes (session
 * use); a positive value waits for the user (CLI use).
 *
 * An unreachable helper is an outcome, not a crash: it is returned as
 * `{ ready: false, unreachable }` so both entry points report the same sentence.
 */
export async function preparePermissions(client, options = {}) {
	try {
		return await repairPermissions(client, options);
	} catch (error) {
		if (!isHelperUnreachable(error)) throw error;
		return { ready: false, unreachable: error.socketPath ?? client.socketPath, missing: [...HELPER_PERMISSION_KINDS] };
	}
}

async function repairPermissions(client, options) {
	const report = options.report ?? (() => {});
	const timeoutMs = options.timeoutMs ?? 0;
	const pollMs = options.pollMs ?? 2_000;
	const sleep = options.sleep ?? delay;

	if (!(await client.running())) await client.launch();
	// A helper can also die after the first read — an OS kill, or a relaunch the
	// security scan blocked. One relaunch is the same recovery as the read above;
	// whatever is still unreachable after it is reported, never retried in a loop.
	let relaunched = false;
	const readStatus = async () => {
		try {
			return await client.status();
		} catch (error) {
			if (!isHelperUnreachable(error) || relaunched) throw error;
			relaunched = true;
			await client.launch();
			return await client.status();
		}
	};
	let status = await readStatus();
	if (allGranted(status)) return { ready: true, status, reset: false, waited: false };

	// A grant can exist while this long-lived process still answers "denied", so a
	// restart comes first: a valid grant must never be thrown away.
	await client.restart();
	status = await readStatus();
	if (allGranted(status)) return { ready: true, status, reset: false, waited: false };

	// A fresh process still reports missing, so no row matches this binary. Any row
	// left in the database belongs to an older signature and would keep denying.
	const missing = missingKinds(status);
	const bundleId = await client.resetGrants(missing);
	await client.restart();
	// Register one kind at a time: the first before the panel appears, later ones
	// when their step becomes current, so the Screen Recording prompt cannot
	// hijack the pane opened for step 1. A helper that cannot draw the panel gets
	// every missing kind registered before its panes open, as before.
	await client.register(missing[0]);
	const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
	// The panel advances only while this call polls, so a call that returns at once
	// keeps the old behaviour, as does a helper that cannot draw the panel.
	const guide = deadline > 0 ? await startGuide(client, missing) : undefined;
	try {
		// Each pane replaces the previous one in System Settings. With the panel the user
		// is walked through them in order; without it every missing pane is still opened.
		if (guide) {
			await client.openPane(missing[0]);
		} else {
			for (const kind of missing.slice(1)) await client.register(kind);
			for (const kind of missing) await client.openPane(kind);
		}
		report({ phase: "waiting", status, missing, bundleId, guided: guide !== undefined });

		while (deadline > 0 && Date.now() < deadline) {
			await sleep(pollMs);
			status = await readStatus();
			await guide?.advance(missingKinds(status));
			// The helper keeps the finished panel up briefly, then removes it itself.
			if (allGranted(status)) return { ready: true, status, reset: true, waited: true, bundleId };
		}
		const final = await readStatus();
		if (allGranted(final)) await guide?.advance([]);
		else await guide?.close();
		return { ready: allGranted(final), status: final, reset: true, waited: deadline > 0, missing: missingKinds(final), bundleId };
	} catch (error) {
		await guide?.close();
		throw error;
	}
}

/** Read-only status: never launches, registers, resets, or opens a pane. */
export async function readPermissions(client) {
	try {
		const status = await client.status();
		return { installed: true, status, missing: missingKinds(status) };
	} catch {
		return { installed: false, status: undefined, missing: [...HELPER_PERMISSION_KINDS] };
	}
}

export function permissionSummary(status) {
	if (!status) return "无法读取";
	return HELPER_PERMISSION_KINDS.map((kind) => `${permissionKindLabel(kind)}：${status[kind] === true ? "已授予" : "缺失"}`).join("；");
}