import { macosBackend } from "./macos/backend.ts";
import { isBrowserApp, isChromeFamilyApp, isElectronOrChromiumApp, openBrowserLocationWithAppleScript } from "./macos/browser.ts";
import { ensureMacosReady } from "./macos/permissions.ts";
import {
	activateMacosCuaBackend,
	checkCuaDriverPermissions,
	cuaDriverPermissionError,
	requestedMacosBackend,
	type CuaDriverBackend,
	type CuaDriverClient,
} from "./macos/cua-driver-backend.ts";
import type { ComputerUsePlatformBackend, PlatformName } from "./types.ts";
import { linuxBackend } from "./linux/backend.ts";
import { windowsBackend } from "./windows/backend.ts";

interface ActiveCuaBackend {
	backend: CuaDriverBackend;
	client: CuaDriverClient;
	binaryPath: string;
}

let backendSelection: Promise<ActiveCuaBackend | undefined> | undefined;
let activeCuaBackend: ActiveCuaBackend | undefined;

function activeMacosBackend(): Promise<ActiveCuaBackend | undefined> {
	if (!backendSelection) {
		backendSelection = activateMacosCuaBackend({
			onFatal: (backend) => {
				if (activeCuaBackend?.backend === backend) {
					activeCuaBackend = undefined;
					backendSelection = undefined;
				}
			},
		}).then((result) => {
			if (result.kind !== "cua-driver") return undefined;
			const active: ActiveCuaBackend = {
				backend: result.backend,
				client: result.client,
				binaryPath: result.selection.binaryPath!,
			};
			activeCuaBackend = active;
			return active;
		}).catch((error) => {
			activeCuaBackend = undefined;
			backendSelection = undefined;
			throw error;
		});
	}
	return backendSelection;
}

const macosPlatformBackend: ComputerUsePlatformBackend = {
	name: "macos",
	async shutdown() {
		const pending = backendSelection;
		const active = activeCuaBackend;
		if (active) {
			await active.backend.shutdown().catch(() => undefined);
			if (backendSelection === pending) {
				backendSelection = undefined;
				activeCuaBackend = undefined;
			}
			return;
		}
		if (pending) {
			const resolved = await pending.catch(() => undefined);
			await resolved?.backend.shutdown().catch(() => undefined);
			if (backendSelection === pending) {
				backendSelection = undefined;
				activeCuaBackend = undefined;
			}
		}
	},
	async ensureReady(ctx, state, signal) {
		const pending = activeMacosBackend();
		const active = await pending;
		if (active) {
			if (requestedMacosBackend() === "cua-driver") {
				let status;
				try {
					status = await checkCuaDriverPermissions(active.client, { signal });
				} catch (error) {
					await active.backend.shutdown().catch(() => undefined);
					if (backendSelection === pending) {
						backendSelection = undefined;
						activeCuaBackend = undefined;
					}
					throw error;
				}
				if (!status.granted) {
					await active.backend.shutdown().catch(() => undefined);
					if (backendSelection === pending) {
						backendSelection = undefined;
						activeCuaBackend = undefined;
					}
					throw cuaDriverPermissionError(status, active.binaryPath);
				}
			}
			return { ...state, lastPermissionCheckAt: Date.now() };
		}
		return await ensureMacosReady(ctx, state, signal);
	},
	async listApps(signal) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.listApps(signal) : await macosBackend.listApps(signal);
	},
	async listRoots(query, signal) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.listRoots(query, signal) : await macosBackend.listRoots(query, signal);
	},
	async getFrontmost(signal) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.getFrontmost(signal) : await macosBackend.getFrontmost(signal);
	},
	async focusWindow(request, signal, lease) {
		const cua = await activeMacosBackend();
		if (cua) return await cua.backend.focusWindow(request, signal);
		return await macosBackend.focusWindow(request, signal, lease);
	},
	async observe(request, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.observe(request, options) : await macosBackend.observe(request, options);
	},
	async act(request, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.act(request, options) : await macosBackend.act(request, options);
	},
	async actBatch(requests, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.actBatch(requests, options) : await macosBackend.actBatch!(requests, options);
	},
	async inspectOpenTarget(request, options) {
		const cua = await activeMacosBackend();
		if (cua) return await cua.backend.inspectOpenTarget(request, options);
		return await macosBackend.inspectOpenTarget!(request, options);
	},
	async readText(request, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.readText(request, options) : await macosBackend.readText(request, options);
	},
	async waitFor(request, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.backend.waitFor(request, options) : await macosBackend.waitFor(request, options);
	},
	isBrowserApp,
	isChromeFamilyApp,
	isElectronOrChromiumApp,
	openBrowserLocation: openBrowserLocationWithAppleScript,
};

class UnsupportedPlatformBackend implements ComputerUsePlatformBackend {
	readonly name: PlatformName;
	private readonly platform: NodeJS.Platform;

	constructor(platform: NodeJS.Platform) {
		this.platform = platform;
		this.name = platform === "win32" ? "windows" : "linux";
	}

	private unsupported(): never {
		throw new Error(`pi-computer-use does not support platform '${this.platform}' yet.`);
	}

	async ensureReady(): Promise<never> { this.unsupported(); }
	async listApps(): Promise<never> { this.unsupported(); }
	async listRoots(): Promise<never> { this.unsupported(); }
	async getFrontmost(): Promise<never> { this.unsupported(); }
	async focusWindow(): Promise<never> { this.unsupported(); }
	async observe(): Promise<never> { this.unsupported(); }
	async act(): Promise<never> { this.unsupported(); }
	async readText(): Promise<never> { this.unsupported(); }
	async waitFor(): Promise<never> { this.unsupported(); }
	isBrowserApp(): never { this.unsupported(); }
	isChromeFamilyApp(): never { this.unsupported(); }
	async openBrowserLocation(): Promise<boolean> { this.unsupported(); }
}

export function platformBackendForRuntime(platform: NodeJS.Platform = process.platform): ComputerUsePlatformBackend {
	if (platform === "darwin") return macosPlatformBackend;
	if (platform === "win32") return windowsBackend;
	if (platform === "linux") return linuxBackend;
	return new UnsupportedPlatformBackend(platform);
}

export const currentPlatformBackend = platformBackendForRuntime();
