import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Which process identity the permission answers reflect. Platforms may
// attribute grants to a responsible parent process rather than the helper
// executable itself.
export type PermissionAttribution = "helper-app" | "caller";
export type PermissionKind = "accessibility" | "screenRecording";

export interface PermissionSource {
	attribution: PermissionAttribution;
	pid?: number;
	parentPid?: number;
	executablePath?: string;
	parentPath?: string;
	parentBundleId?: string;
	os?: string;
}

export interface PermissionStatus {
	accessibility: boolean;
	screenRecording: boolean;
	screenRecordingPreflight?: boolean;
	source?: PermissionSource;
}

interface PermissionKindCopy {
	kind: PermissionKind;
	openOption: string;
}

interface PermissionFlowCopy {
	nonInteractiveError(helperPath: string): string;
	prompt(status: PermissionStatus, helperPath: string, hint?: string): string;
	incompleteError(helperPath: string): string;
	readyMessage: string;
	stillMissing(kinds: PermissionKind[]): string;
}

export type GuideStepState = "granted" | "current" | "pending";

export interface GuideStep {
	kind: PermissionKind;
	state: GuideStepState;
}

/**
 * The step panel a platform helper can draw beside its settings window. It only
 * renders: the flow re-sends the full state on every poll, which also keeps the
 * panel alive, and a helper that cannot draw it rejects `show`.
 */
export interface PermissionGuide {
	show(steps: GuideStep[], signal?: AbortSignal): Promise<void>;
	hide(): Promise<void>;
}

export interface PermissionBridge {
	kinds: PermissionKindCopy[];
	copy: PermissionFlowCopy;
	checkPermissions(signal?: AbortSignal): Promise<PermissionStatus>;
	registerPermissions(kind: PermissionKind | undefined, signal?: AbortSignal): Promise<void>;
	openPermissionPane(kind: PermissionKind, signal?: AbortSignal): Promise<void>;
	// Platforms may cache permission answers per process, so restart before
	// recheck lets a new grant become visible to the helper.
	restartHelper(signal?: AbortSignal): Promise<void>;
	permissionHint?: string;
	guide?: PermissionGuide;
	/** How often the flow re-reads the grants while the menu is open. */
	pollMs?: number;
	sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted.");
}

function granted(status: PermissionStatus, kind: PermissionKind): boolean {
	return status[kind] === true;
}

function allGranted(status: PermissionStatus, kinds: PermissionKindCopy[]): boolean {
	return kinds.every(({ kind }) => granted(status, kind));
}

function missingKinds(status: PermissionStatus, kinds: PermissionKindCopy[]): PermissionKind[] {
	return kinds.flatMap(({ kind }) => granted(status, kind) ? [] : [kind]);
}

/** The first kind still missing is the one the user acts on; the rest wait their turn. */
export function guideSteps(kinds: PermissionKind[], missing: PermissionKind[]): GuideStep[] {
	const current = kinds.find((kind) => missing.includes(kind));
	return kinds.map((kind) => ({ kind, state: !missing.includes(kind) ? "granted" : kind === current ? "current" : "pending" }));
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}

/**
 * Drives the panel and the settings pane from the latest status. Opening the next
 * pane is the only side effect beyond drawing, and it happens once per kind.
 */
function guideDriver(bridge: PermissionBridge, guide: PermissionGuide, signal?: AbortSignal, registeredKind?: PermissionKind) {
	const kinds = bridge.kinds.map(({ kind }) => kind);
	let current: PermissionKind | undefined;
	return {
		async advance(status: PermissionStatus) {
			const missing = missingKinds(status, bridge.kinds);
			// A helper that is restarting misses one refresh; the next poll redraws it.
			await guide.show(guideSteps(kinds, missing), signal).catch(() => undefined);
			const next = kinds.find((kind) => missing.includes(kind));
			if (next === undefined || next === current) return;
			current = next;
			// Register one kind at a time, when its step becomes current, so the
			// later system prompt cannot hijack the pane opened for an earlier step.
			if (next !== registeredKind) await bridge.registerPermissions(next, signal).catch(() => undefined);
			registeredKind = next;
			await bridge.openPermissionPane(next, signal).catch(() => undefined);
		},
		hide: () => guide.hide().catch(() => undefined),
	};
}

async function startGuide(bridge: PermissionBridge, status: PermissionStatus, signal: AbortSignal | undefined, registeredKind?: PermissionKind) {
	if (!bridge.guide) return undefined;
	const kinds = bridge.kinds.map(({ kind }) => kind);
	try {
		await bridge.guide.show(guideSteps(kinds, missingKinds(status, bridge.kinds)), signal);
	} catch {
		// A helper built before the panel: the menu alone, exactly as before.
		return undefined;
	}
	const driver = guideDriver(bridge, bridge.guide, signal, registeredKind);
	await driver.advance(status);
	return driver;
}

export async function ensurePermissions(
	ctx: ExtensionContext,
	bridge: PermissionBridge,
	helperPath: string,
	signal?: AbortSignal,
): Promise<PermissionStatus> {
	let status = await bridge.checkPermissions(signal);
	if (allGranted(status, bridge.kinds)) return status;

	if (!ctx.hasUI) throw new Error(bridge.copy.nonInteractiveError(helperPath));

	// Register the first missing kind with TCC before prompting so its pane can
	// already list the helper. Each later step registers its own kind when it
	// becomes current, so the Screen Recording prompt cannot hijack step 1.
	const initialMissing = missingKinds(status, bridge.kinds);
	await bridge.registerPermissions(initialMissing[0], signal).catch(() => undefined);
	const guide = await startGuide(bridge, status, signal, initialMissing[0]);
	if (!guide) {
		// A helper built before the panel: register the remaining kinds up front,
		// exactly as the original both-at-once menu flow did.
		for (const kind of initialMissing.slice(1)) await bridge.registerPermissions(kind, signal).catch(() => undefined);
	}
	try {
		status = await promptUntilGranted(ctx, bridge, helperPath, status, guide, signal);
		await guide?.advance(status);
		return status;
	} catch (error) {
		await guide?.hide();
		throw error;
	}
}

async function promptUntilGranted(
	ctx: ExtensionContext,
	bridge: PermissionBridge,
	helperPath: string,
	initial: PermissionStatus,
	guide: ReturnType<typeof guideDriver> | undefined,
	signal?: AbortSignal,
): Promise<PermissionStatus> {
	let status = initial;
	while (!allGranted(status, bridge.kinds)) {
		throwIfAborted(signal);

		const missing = missingKinds(status, bridge.kinds);
		const options = bridge.kinds
			.filter(({ kind }) => missing.includes(kind))
			.map(({ openOption }) => openOption);
		options.push("Recheck (restarts helper)", "Cancel");

		// With the panel up, grants are read in the background and the menu closes by
		// itself once they are all on; the menu stays for Recheck and Cancel.
		const menu = new AbortController();
		const stopMenu = () => menu.abort();
		signal?.addEventListener("abort", stopMenu, { once: true });
		// A changed set of missing kinds also closes the menu, so it is redrawn with
		// options that match what is still missing.
		let watched: PermissionStatus | undefined;
		const watcher = guide ? (async () => {
			const sleep = bridge.sleep ?? defaultSleep;
			while (!menu.signal.aborted) {
				await sleep(bridge.pollMs ?? 2_000, menu.signal);
				if (menu.signal.aborted) return;
				const next = await bridge.checkPermissions(signal).catch(() => undefined);
				if (!next || menu.signal.aborted) continue;
				await guide.advance(next);
				if (missingKinds(next, bridge.kinds).join() !== missing.join()) {
					watched = next;
					menu.abort();
				}
			}
		})() : undefined;
		let choice: string | undefined;
		try {
			choice = await ctx.ui.select(bridge.copy.prompt(status, helperPath, bridge.permissionHint), options, { signal: menu.signal });
		} catch (error) {
			if (!watched) throw error;
		} finally {
			menu.abort();
			signal?.removeEventListener("abort", stopMenu);
			await watcher;
		}
		throwIfAborted(signal);
		if (watched) {
			status = watched;
			if (allGranted(status, bridge.kinds)) ctx.ui.notify(bridge.copy.readyMessage, "info");
			continue;
		}
		if (!choice || choice === "Cancel") throw new Error(bridge.copy.incompleteError(helperPath));

		const selected = bridge.kinds.find(({ openOption }) => choice === openOption);
		if (selected) {
			if (guide) await bridge.registerPermissions(selected.kind, signal).catch(() => undefined);
			await bridge.openPermissionPane(selected.kind, signal);
		}

		if (choice.startsWith("Recheck")) {
			// Restart first: permission decisions can be cached by a running
			// helper process and remain stale after the user grants access.
			await bridge.restartHelper(signal);
			status = await bridge.checkPermissions(signal);
			if (allGranted(status, bridge.kinds)) {
				ctx.ui.notify(bridge.copy.readyMessage, "info");
			} else {
				ctx.ui.notify(bridge.copy.stillMissing(missingKinds(status, bridge.kinds)), "warning");
				// The restarted helper starts without a panel; redraw it right away.
				await guide?.advance(status);
			}
		}
	}

	return status;
}
