// Minimal Chrome DevTools Protocol client.
//
// Opt-in: set PI_COMPUTER_USE_CDP_PORT to the --remote-debugging-port of a
// running Chromium-family browser. When active, navigate_browser uses
// Page.navigate (event-driven, no AppleScript) and recent console messages
// and uncaught exceptions are attached to tool results. Everything else
// keeps the AX/CGEvent path, so with the env var unset this module is inert.

import { randomUUID } from "node:crypto";
import { cdpPortsForProcessTree, discoverCdp } from "./cdp-discovery.ts";
import { cdpSnapshotOutline } from "./cdp-outline.ts";

export {
	configuredCdpPorts,
	cdpPortsForProcessTree,
	discoverCdp,
	discoverCdpCandidates,
	discoverCdpPorts,
	parseCdpCandidatesFromPsOutput,
	parseCdpDiscoveryFromPsOutput,
	parseCdpPortsFromPsOutput,
	resetCdpDiscoveryCache,
} from "./cdp-discovery.ts";
import { CdpTab, type CdpConsoleEntry, type WindowFrame } from "./cdp-tab.ts";
import type { SerializedOutline } from "./outline.ts";
import { pickTab, tabMatchesFrame, titlesMatch, type CdpPageTarget } from "./cdp-tab-pick.ts";

export { CdpTab, type CdpConsoleEntry, type WindowFrame } from "./cdp-tab.ts";

const CDP_CONTEXT_PREFIX = "browser:";
const CONNECT_FAILURE_RETRY_MS = 5_000;

export interface CdpPageContext {
	contextId: string;
	targetId: string;
	title: string;
	url: string;
}

export interface CdpSnapshotTarget {
	ref: string;
	source: "browser_ax";
	role: string;
	name: string;
	value?: string;
	actions: string[];
	backendNodeId?: number;
}

export interface CdpPageSnapshot {
	contextId: string;
	snapshotId: string;
	targetId: string;
	title: string;
	url: string;
	capturedAt: number;
	text: string;
	targets: CdpSnapshotTarget[];
	outline: SerializedOutline;
	/**
	 * Whether the accessibility scan itself completed.
	 *
	 * A failed or malformed `Accessibility.getFullAXTree` leaves an outline with no
	 * nodes, and "no nodes" is not "no such element": absence may only be concluded
	 * from a complete scan.
	 */
	scanComplete: boolean;
	diagnostics: {
		cdp: "connected";
		targetCount: number;
	};
}

export interface CdpEvaluationResult {
	contextId: string;
	value: unknown;
}

const connectedTabs = new Map<string, CdpTab>();
const connectingTabs = new Map<string, Promise<CdpTab>>();
const connectedTabPids = new Map<string, number | undefined>();
let lastConnectFailureAt = 0;

/** Close session-owned CDP state without affecting the browser process. */
export function disconnectCdp(): void {
	for (const tab of connectedTabs.values()) tab.close();
	connectedTabs.clear();
	connectingTabs.clear();
	connectedTabPids.clear();
	lastConnectFailureAt = 0;
}

async function candidatePorts(pid?: number): Promise<string[]> {
	const snapshot = await discoverCdp(process.env);
	if (pid === undefined) {
		return [...new Set(snapshot.candidates.map((candidate) => candidate.port))];
	}
	return cdpPortsForProcessTree(snapshot, pid);
}

async function connectTab(match: CdpPageTarget, pid?: number): Promise<CdpTab> {
	const existing = connectedTabs.get(match.id);
	if (existing?.isOpen) {
		existing.title = match.title;
		existing.url = match.url ?? existing.url;
		if (pid !== undefined) connectedTabPids.set(match.id, pid);
		return existing;
	}
	let connecting = connectingTabs.get(match.id);
	if (!connecting) {
		connecting = CdpTab.connect(match.webSocketDebuggerUrl!, match.id, match.title, match.url ?? "");
		connectingTabs.set(match.id, connecting);
	}
	let connected: CdpTab;
	try {
		connected = await connecting;
	} finally {
		connectingTabs.delete(match.id);
	}
	connectedTabs.set(match.id, connected);
	connectedTabPids.set(match.id, pid);
	return connected;
}

async function resolveWindowTab(
	windowTitle: string,
	frame?: WindowFrame,
	pid?: number,
): Promise<{ tab: CdpTab; page: CdpPageTarget } | undefined> {
	if (typeof WebSocket === "undefined") return undefined;
	const ports = await candidatePorts(pid);
	if (ports.length === 0) return undefined;
	if (Date.now() - lastConnectFailureAt < CONNECT_FAILURE_RETRY_MS) return undefined;

	for (const [id, tab] of connectedTabs) {
		const cachedPid = connectedTabPids.get(id);
		if (!tab.isOpen || !titlesMatch(tab.title, windowTitle)) continue;
		if (pid !== undefined && cachedPid !== undefined && cachedPid !== pid) continue;
		if (await tabMatchesFrame(tab, frame)) {
			return { tab, page: { id: tab.targetId, type: "page", title: tab.title, url: tab.url } };
		}
	}

	try {
		const pages = await cdpPages({ pid });
		const match = await pickTab(pages, windowTitle, frame);
		if (!match) return undefined;
		const tab = await connectTab(match, pid);
		return { tab, page: match };
	} catch {
		lastConnectFailureAt = Date.now();
		return undefined;
	}
}

/**
 * Returns a CDP connection to the tab matching the controlled window's title
 * (and, when provided, the window's screen frame), or undefined when CDP is
 * disabled, unreachable, or no tab matches. Candidate ports are restricted to
 * `pid` and its process tree so one app cannot attach to another's debugger.
 */
export async function cdpTabForWindow(windowTitle: string, frame?: WindowFrame, pid?: number): Promise<CdpTab | undefined> {
	return (await resolveWindowTab(windowTitle, frame, pid))?.tab;
}

export async function listCdpPageContexts(pid?: number): Promise<CdpPageContext[]> {
	const pages = await cdpPages({ pid });
	return pages.map((page) => ({
		contextId: cdpContextId(page.id),
		targetId: page.id,
		title: page.title,
		url: page.url ?? "",
	}));
}

/** Snapshot over an already-resolved tab without another `/json/list` fetch. */
export async function cdpSnapshotForTab(tab: CdpTab): Promise<CdpPageSnapshot> {
	const page: CdpPageTarget = { id: tab.targetId, type: "page", title: tab.title, url: tab.url };
	return await snapshotTab(tab, page, cdpContextId(tab.targetId));
}

/** Snapshot taken over an existing window-matched CDP tab (Electron/Chromium fast lane). */
export async function cdpSnapshotForWindow(windowTitle: string, frame?: WindowFrame, pid?: number): Promise<CdpPageSnapshot | undefined> {
	const resolved = await resolveWindowTab(windowTitle, frame, pid);
	if (!resolved) return undefined;
	return await snapshotTab(resolved.tab, resolved.page, cdpContextId(resolved.page.id));
}

export async function cdpClickForContext(contextId: string, backendNodeId: number): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => {
		await tab.clickBackendNode(backendNodeId);
		return true;
	})) === true;
}

export async function cdpTypeForContext(contextId: string, backendNodeId: number, text: string, replace: boolean): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => {
		await tab.typeIntoBackendNode(backendNodeId, text, replace);
		return true;
	})) === true;
}

export async function cdpScrollForContext(contextId: string, deltaX: number, deltaY: number, backendNodeId?: number): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => {
		await tab.scrollBy(deltaX, deltaY, backendNodeId);
		return true;
	})) === true;
}

export async function cdpTypeFocusedForContext(contextId: string, text: string): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => { await tab.typeIntoFocused(text); return true; })) === true;
}

export async function cdpKeypressForContext(contextId: string, keys: string[]): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => { await tab.keypress(keys); return true; })) === true;
}

export async function cdpMouseForContext(contextId: string, x: number, y: number, type: "mouseMoved" | "mousePressed" | "mouseReleased", button: "left" | "right" | "middle" = "left", clickCount = 1): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => { await tab.mouseAt(x, y, type, button, clickCount); return true; })) === true;
}

export async function cdpDragForContext(contextId: string, path: Array<{ x: number; y: number }>): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => { await tab.dragPath(path); return true; })) === true;
}

export async function cdpNavigateContext(contextId: string, url: string): Promise<boolean> {
	return (await withCdpContextTab(contextId, async (tab) => {
		await tab.navigate(url);
		return true;
	})) === true;
}

export async function cdpEvaluateForContext(contextId: string, expression: string): Promise<CdpEvaluationResult | undefined> {
	const page = await cdpPageForContext(contextId);
	if (!page?.webSocketDebuggerUrl) return undefined;
	const tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title);
	try {
		return { contextId, value: await tab.evaluate(expression) };
	} finally {
		tab.close();
	}
}

export async function cdpSnapshotForContext(contextId: string): Promise<CdpPageSnapshot | undefined> {
	const page = await cdpPageForContext(contextId);
	if (!page?.webSocketDebuggerUrl) return undefined;

	const tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title);
	try {
		return await snapshotTab(tab, page, contextId);
	} finally {
		tab.close();
	}
}

async function snapshotTab(tab: CdpTab, page: CdpPageTarget, contextId: string): Promise<CdpPageSnapshot> {
	const [textValue, scanned] = await Promise.all([
		tab.evaluate("document.body ? document.body.innerText : ''").catch(() => ""),
		tab.accessibilityTree().catch(() => undefined),
	]);
	// Keep the failure visible: a swallowed error would otherwise look like a page
	// whose accessibility tree is empty, and a later `until: absent` would report a
	// condition as gone because the read failed, not because the node left.
	const scanComplete = Array.isArray(scanned);
	const nodes = scanComplete ? scanned : [];
	const snapshotId = randomUUID();
	const { targets, outline } = cdpSnapshotOutline(snapshotId, nodes);
	return {
		contextId,
		snapshotId,
		targetId: page.id,
		title: page.title,
		url: page.url ?? "",
		capturedAt: Date.now(),
		text: typeof textValue === "string" ? textValue : String(textValue ?? ""),
		targets,
		outline,
		scanComplete,
		diagnostics: { cdp: "connected", targetCount: targets.length },
	};
}

async function withCdpContextTab<T>(contextId: string, run: (tab: CdpTab) => Promise<T>): Promise<T | undefined> {
	const page = await cdpPageForContext(contextId);
	if (!page?.webSocketDebuggerUrl) return undefined;
	const tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title);
	try {
		return await run(tab);
	} finally {
		tab.close();
	}
}

async function cdpPageForContext(contextId: string): Promise<CdpPageTarget | undefined> {
	if (!contextId.startsWith(CDP_CONTEXT_PREFIX)) return undefined;
	const targetId = contextId.slice(CDP_CONTEXT_PREFIX.length);
	const pages = await cdpPages();
	return pages.find((candidate) => candidate.id === targetId);
}

async function cdpPages(options: { pid?: number } = {}): Promise<CdpPageTarget[]> {
	if (typeof WebSocket === "undefined") return [];
	const ports = await candidatePorts(options.pid);
	if (ports.length === 0) return [];
	const pages: CdpPageTarget[] = [];
	await Promise.all(ports.map(async (port) => {
		try {
			const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(750) });
			if (!response.ok) return;
			const targets = (await response.json()) as CdpPageTarget[];
			if (!Array.isArray(targets)) return;
			for (const target of targets) {
				if (target.type !== "page" || !target.webSocketDebuggerUrl || !isLocalDebuggerWebSocket(target.webSocketDebuggerUrl, port)) continue;
				pages.push(target);
			}
		} catch {
			// Port closed or no debugger endpoint; try the remaining ports.
		}
	}));
	return pages;
}

function cdpContextId(targetId: string): string {
	return `${CDP_CONTEXT_PREFIX}${targetId}`;
}

function isLocalDebuggerWebSocket(wsUrl: string, expectedPort: string | undefined): boolean {
	try {
		const parsed = new URL(wsUrl);
		const localHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
		return (parsed.protocol === "ws:" || parsed.protocol === "wss:") && localHosts.has(parsed.hostname) && parsed.port === expectedPort;
	} catch {
		return false;
	}
}

