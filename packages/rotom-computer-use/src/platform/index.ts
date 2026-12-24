import { macosBackend } from "./macos/backend.ts";
import { isBrowserApp, isChromeFamilyApp, isElectronOrChromiumApp, openBrowserLocationWithAppleScript } from "./macos/browser.ts";
import { ensureMacosReady } from "./macos/permissions.ts";
import {
	CUA_DRIVER_EMBEDDED_ENV,
	CuaDriverClient,
	createCuaDriverBackend,
	selectMacosBackendKind,
	type CuaDriverBackend,
} from "./macos/cua-driver-backend.ts";
import type { ComputerUsePlatformBackend, PlatformName } from "./types.ts";
import { linuxBackend } from "./linux/backend.ts";
import { windowsBackend } from "./windows/backend.ts";

let backendSelection: Promise<CuaDriverBackend | undefined> | undefined;
let activeCuaBackend: CuaDriverBackend | undefined;

function activeMacosBackend(): Promise<CuaDriverBackend | undefined> {
	if (!backendSelection) {
		backendSelection = (async () => {
			const selection = await selectMacosBackendKind();
			if (selection.kind !== "cua-driver" || !selection.binaryPath) return undefined;
			let backend: CuaDriverBackend | undefined;
			const client = new CuaDriverClient({
				binaryPath: selection.binaryPath,
				embedded: process.env[CUA_DRIVER_EMBEDDED_ENV] === "1",
				onFatal: () => {
					if (backend && activeCuaBackend === backend) {
						activeCuaBackend = undefined;
						backendSelection = undefined;
					}
				},
			});
			backend = createCuaDriverBackend(client);
			activeCuaBackend = backend;
			await client.start();
			return backend;
		})().catch((error) => {
			activeCuaBackend = undefined;
			backendSelection = undefined;
			throw error;
		});
	}
	return backendSelection;
}

function cuaUnsupported(method: string): Error {
	return new Error(
		`The cua-driver macOS backend does not implement '${method}'. Set PI_COMPUTER_USE_BACKEND=helper (or unset it) to use the Swift helper backend.`,
	);
}

const macosPlatformBackend: ComputerUsePlatformBackend = {
	name: "macos",
	async shutdown() {
		const pending = backendSelection;
		const backend = activeCuaBackend;
		backendSelection = undefined;
		activeCuaBackend = undefined;
		if (backend) {
			await backend.shutdown().catch(() => undefined);
			return;
		}
		if (pending) {
			const resolved = await pending.catch(() => undefined);
			await resolved?.shutdown().catch(() => undefined);
		}
	},
	async ensureReady(ctx, state, signal) {
		// cua-driver runs with --no-permissions-gate; the Swift helper keeps its
		// existing permission gate and diagnostics when selected.
		if (await activeMacosBackend()) return { ...state, ready: true, lastPermissionCheckAt: Date.now() };
		return await ensureMacosReady(ctx, state, signal);
	},
	async listApps(signal) {
		const cua = await activeMacosBackend();
		return cua ? await cua.listApps(signal) : await macosBackend.listApps(signal);
	},
	async listRoots(query, signal) {
		const cua = await activeMacosBackend();
		return cua ? await cua.listRoots(query, signal) : await macosBackend.listRoots(query, signal);
	},
	async getFrontmost(signal) {
		const cua = await activeMacosBackend();
		return cua ? await cua.getFrontmost(signal) : await macosBackend.getFrontmost(signal);
	},
	async focusWindow(request, signal, lease) {
		const cua = await activeMacosBackend();
		if (cua) return await cua.focusWindow(request, signal);
		return await macosBackend.focusWindow(request, signal, lease);
	},
	async observe(request, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.observe(request, options) : await macosBackend.observe(request, options);
	},
	async act(request, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.act(request, options) : await macosBackend.act(request, options);
	},
	async actBatch(requests, options) {
		const cua = await activeMacosBackend();
		return cua ? await cua.actBatch(requests, options) : await macosBackend.actBatch!(requests, options);
	},
	async inspectOpenTarget(request, options) {
		const cua = await activeMacosBackend();
		if (cua) throw cuaUnsupported("inspectOpenTarget");
		return await macosBackend.inspectOpenTarget!(request, options);
	},
	async readText(request, options) {
		const cua = await activeMacosBackend();
		if (cua) throw cuaUnsupported("readText");
		return await macosBackend.readText(request, options);
	},
	async waitFor(request, options) {
		const cua = await activeMacosBackend();
		if (cua) throw cuaUnsupported("waitFor");
		return await macosBackend.waitFor(request, options);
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
