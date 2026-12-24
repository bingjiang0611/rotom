// Missing query methods for the cua-driver macOS backend: bounded text reads,
// cancellable condition polling, and safe filesystem metadata for AXOpen targets.
import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CuaDriverClient, CuaDriverRpcError, type CuaDriverRequestOptions } from "./cua-driver-client.ts";
import { isRecord, toFiniteNumber, toOptionalString, type LookMeta } from "./cua-driver-protocol.ts";
import type { OutlineNode } from "../../outline.ts";
import type { OpenTarget, OpenTargetKind } from "../../open-target.ts";
import type {
	PlatformReadTextRequest,
	PlatformReadTextResponse,
	PlatformWaitForRequest,
	PlatformWaitForResponse,
	PlatformTarget,
} from "../types.ts";

export interface RawCuaElement {
	element_index?: number;
	parent_index?: number;
	element_token?: string;
	role?: string;
	subrole?: string;
	title?: string;
	label?: string;
	value?: unknown;
	description?: string;
	help?: string;
	placeholder?: string;
	identifier?: string;
	actions?: string[];
	url?: string;
	[key: string]: unknown;
}

export interface CuaDriverQueryDeps {
	client: CuaDriverClient;
	getLook: (lookId: string) => LookMeta | undefined;
	resolvePidWindow: (target: PlatformTarget, signal?: AbortSignal) => Promise<{ pid?: number; windowId?: number }>;
}

export interface CuaDriverQueryMethods {
	inspectOpenTarget(request: { lookId: string; pid: number; ref: string }, options?: CuaDriverRequestOptions): Promise<OpenTarget>;
	readText(request: PlatformReadTextRequest, options?: CuaDriverRequestOptions): Promise<PlatformReadTextResponse>;
	waitFor(request: PlatformWaitForRequest, options?: CuaDriverRequestOptions): Promise<PlatformWaitForResponse>;
}

const SECURE_ROLES = new Set(["AXSecureTextField"]);
const TEXT_INPUT_ROLES = new Set(["AXTextArea", "AXTextField", "AXSearchField", "AXComboBox"]);
const PACKAGE_EXTENSIONS = new Set([".app", ".bundle", ".framework", ".plugin", ".xpc", ".appex", ".kext", ".prefpane", ".qlgenerator", ".service"]);

function isSecureRole(role: string, subrole: string): boolean {
	return SECURE_ROLES.has(role) || SECURE_ROLES.has(subrole);
}

function stringValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return "";
}

function isSecureElement(element: RawCuaElement): boolean {
	return isSecureRole(toOptionalString(element.role) ?? "", toOptionalString(element.subrole) ?? "");
}

function displayElementValue(element: RawCuaElement): string {
	if (isSecureElement(element)) return "";
	return stringValue(element.value);
}

function displayElementTitle(element: RawCuaElement): string {
	if (isSecureElement(element)) return "";
	return toOptionalString(element.title) ?? toOptionalString(element.label) ?? "";
}

function displayElementDescription(element: RawCuaElement): string {
	if (isSecureElement(element)) return "";
	return toOptionalString(element.description) ?? toOptionalString(element.help) ?? toOptionalString(element.placeholder) ?? "";
}

async function readWindowElements(
	client: CuaDriverClient,
	pid: number,
	windowId: number,
	options: CuaDriverRequestOptions = {},
): Promise<RawCuaElement[]> {
	const result = await client.callTool("get_window_state", {
		pid,
		window_id: windowId,
		include_accessibility_tree: true,
		include_screenshot: false,
		tree_format: "elements",
		max_elements: 2000,
		max_depth: 25,
	}, options);
	const sc = isRecord(result.structuredContent) ? result.structuredContent : {};
	return Array.isArray(sc.elements) ? (sc.elements.filter(isRecord) as RawCuaElement[]) : [];
}

function normalizeIdentity(parts: string[]): string {
	return parts.join(" ").trim().replace(/\s+/g, " ").toLowerCase();
}

function elementIdentity(element: RawCuaElement): string {
	return normalizeIdentity([
		displayElementTitle(element),
		displayElementDescription(element),
		displayElementValue(element),
	]);
}

function nodeIdentity(node: OutlineNode): string {
	return normalizeIdentity([node.title, node.description, node.value]);
}

function frameCenterDistance(element: RawCuaElement, node: OutlineNode): number {
	const frame = isRecord(element.frame) ? element.frame : {};
	const x = toFiniteNumber(frame.x, 0) + toFiniteNumber(frame.w, 0) / 2;
	const y = toFiniteNumber(frame.y, 0) + toFiniteNumber(frame.h, 0) / 2;
	const rect = node.rect ?? { x: 0, y: 0, w: 0, h: 0 };
	return Math.hypot(x - (rect.x + rect.w / 2), y - (rect.y + rect.h / 2));
}

function findElementForNode(elements: RawCuaElement[], node: OutlineNode): RawCuaElement | undefined {
	const role = node.role;
	const identifier = node.identifier;
	const identity = nodeIdentity(node);
	const matches = elements.filter((element) => {
		if ((toOptionalString(element.role) ?? "") !== role) return false;
		if (identifier) return (toOptionalString(element.identifier) ?? "") === identifier;
		return elementIdentity(element) === identity;
	});
	if (matches.length <= 1) return matches[0];
	return [...matches].sort((left, right) => frameCenterDistance(left, node) - frameCenterDistance(right, node))[0];
}

function tokenIndex(token: string | undefined): number | undefined {
	if (!token) return undefined;
	const match = /:(\d+)$/.exec(token);
	return match ? Number(match[1]) : undefined;
}

function resolveFreshElement(elements: RawCuaElement[], node: OutlineNode, wireRef: string | undefined): RawCuaElement | undefined {
	const exact = wireRef ? elements.find((element) => element.element_token === wireRef) : undefined;
	if (exact) return exact;
	const byIdentity = findElementForNode(elements, node);
	if (byIdentity) return byIdentity;
	const roleMatches = elements.filter((element) => (toOptionalString(element.role) ?? "") === node.role && typeof element.element_token === "string");
	const index = tokenIndex(node.wireRef ?? wireRef);
	if (index !== undefined) {
		const byIndex = roleMatches.find((element) => Math.trunc(toFiniteNumber(element.element_index, -1)) === index);
		if (byIndex) return byIndex;
	}
	if (roleMatches.length === 0) return undefined;
	return [...roleMatches].sort((left, right) => frameCenterDistance(left, node) - frameCenterDistance(right, node))[0];
}

function refreshLookTokens(meta: LookMeta, elements: RawCuaElement[]): void {
	for (const node of meta.outline.nodes) {
		const oldToken = node.wireRef;
		const fresh = resolveFreshElement(elements, node, oldToken);
		const newToken = fresh?.element_token;
		if (!newToken || newToken === oldToken) continue;
		if (oldToken) meta.outline.wireRefToRef.delete(oldToken);
		node.wireRef = newToken;
		meta.outline.refToWireRef.set(node.ref, newToken);
		meta.outline.wireRefToRef.set(newToken, node.ref);
	}
}

function resolveLookNode(meta: LookMeta, ref: string): OutlineNode | undefined {
	return meta.outline.nodes.find((node) => node.ref === ref || node.wireRef === ref);
}

function wireToken(ref: string): string | undefined {
	return /^s[0-9a-f]{8}:\d+$/.test(ref) ? ref : undefined;
}

function abortError(): Error {
	return new Error("Operation aborted.");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(1, ms));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function windowExists(
	client: CuaDriverClient,
	pid: number,
	windowId: number,
	options: CuaDriverRequestOptions,
): Promise<boolean> {
	const sc = await client.request<{ windows?: Array<{ window_id?: number; pid?: number }> }>("list_windows", { pid }, { signal: options.signal, timeoutMs: Math.min(options.timeoutMs ?? 2_000, 2_000) });
	return Array.isArray(sc.windows) && sc.windows.some((window) => Math.trunc(toFiniteNumber(window?.window_id, -1)) === windowId);
}

function ancestorsOf(element: RawCuaElement, byIndex: Map<number, RawCuaElement>): RawCuaElement[] {
	const chain: RawCuaElement[] = [element];
	let current = element;
	const seen = new Set<number>();
	while (Number.isFinite(current.parent_index)) {
		const index = Math.trunc(current.parent_index!);
		if (seen.has(index)) break;
		seen.add(index);
		const parent = byIndex.get(index);
		if (!parent) break;
		chain.push(parent);
		current = parent;
	}
	return chain;
}

function scopeCandidates(elements: RawCuaElement[], scopeExact: boolean, scopeNode: OutlineNode | undefined): RawCuaElement[] {
	if (scopeNode) {
		const scopeElement = findElementForNode(elements, scopeNode);
		if (!scopeElement) return [];
		const byIndex = new Map<number, RawCuaElement>();
		for (const element of elements) {
			if (Number.isFinite(element.element_index)) byIndex.set(Math.trunc(element.element_index!), element);
		}
		const scopeIndex = Number.isFinite(scopeElement.element_index) ? Math.trunc(scopeElement.element_index!) : undefined;
		if (scopeIndex === undefined) return [scopeElement];
		return elements.filter((element) => ancestorsOf(element, byIndex).some((ancestor) => Math.trunc(ancestor.element_index ?? -1) === scopeIndex));
	}
	if (scopeExact) {
		const root = elements.find((element) => !Number.isFinite(element.parent_index)) ?? elements[0];
		return root ? [root] : [];
	}
	return elements;
}

function matchesWaitCondition(element: RawCuaElement, condition: { role: string; text: string; value: string }): boolean {
	const candidateRole = toOptionalString(element.role) ?? "";
	if (condition.role && candidateRole !== condition.role) return false;
	const display = displayElementValue(element);
	if (condition.text) {
		const haystack = [
			displayElementTitle(element),
			displayElementDescription(element),
			display,
		].join("\n").toLowerCase();
		if (!haystack.includes(condition.text)) return false;
	}
	if (condition.value) {
		if (display.trim().toLowerCase() !== condition.value) return false;
	}
	return true;
}

/** Inspect a file URL into the helper's OpenTarget contract without shells. */
export async function inspectOpenTargetUrl(raw: string | undefined): Promise<OpenTarget> {
	const rawUrl = typeof raw === "string" ? raw.trim() : "";
	let urlString = "";
	let resolvedString = "";
	let kind: OpenTargetKind = "unknown";
	if (rawUrl) {
		let parsed: URL | undefined;
		try {
			parsed = new URL(rawUrl);
		} catch {
			parsed = undefined;
		}
		if (!parsed) {
			urlString = rawUrl;
		} else if (parsed.protocol !== "file:") {
			urlString = parsed.href;
			resolvedString = parsed.href;
		} else {
			urlString = parsed.href;
			let filePath: string | undefined;
			try {
				if (parsed.hostname && parsed.hostname !== "localhost") throw new Error("remote host");
				filePath = fileURLToPath(parsed);
			} catch {
				filePath = undefined;
			}
			if (filePath && !filePath.includes("\0")) {
				let exists = false;
				try {
					await lstat(filePath);
					exists = true;
				} catch {
					exists = false;
				}
				let resolvedPath = filePath;
				try {
					resolvedPath = await realpath(filePath);
				} catch {
					resolvedPath = filePath;
				}
				resolvedString = pathToFileURL(resolvedPath).href;
				if (exists) {
					const originalExtension = path.extname(filePath).toLowerCase();
					const resolvedExtension = path.extname(resolvedPath).toLowerCase();
					try {
						const resolvedStat = await stat(resolvedPath);
						if (PACKAGE_EXTENSIONS.has(originalExtension) || PACKAGE_EXTENSIONS.has(resolvedExtension)) {
							kind = "package";
						} else if (resolvedStat.isDirectory()) {
							kind = "directory";
						} else if (resolvedStat.isFile()) {
							kind = "file";
						}
					} catch {
						kind = "unknown";
					}
				}
			}
		}
	}
	const fingerprint = createHash("sha256").update(`${urlString}\n${resolvedString}\n${kind}`).digest("hex");
	return { kind, fingerprint };
}

export function createCuaDriverQueryMethods(deps: CuaDriverQueryDeps): CuaDriverQueryMethods {
	const { client } = deps;

	async function freshElementsForLook(meta: LookMeta, options: CuaDriverRequestOptions): Promise<RawCuaElement[]> {
		if (meta.pid === undefined || meta.windowId === undefined) return [];
		try {
			return await readWindowElements(client, meta.pid, meta.windowId, options);
		} catch (error) {
			if (error instanceof Error && /aborted/i.test(error.message)) throw error;
			return [];
		}
	}

	return {
		async readText(request: PlatformReadTextRequest, options: CuaDriverRequestOptions = {}): Promise<PlatformReadTextResponse> {
			if (options.signal?.aborted) throw abortError();
			const meta = deps.getLook(request.lookId);
			if (!meta) throw new CuaDriverRpcError(`Look id '${request.lookId}' is no longer available`, "stale_look");
			const node = resolveLookNode(meta, request.elementRef);
			if (!node) throw new CuaDriverRpcError("Element reference is no longer valid", "element_ref_invalid");
			const wireRef = node.wireRef ?? wireToken(request.elementRef);
			const elements = await freshElementsForLook(meta, options);
			refreshLookTokens(meta, elements);
			const fresh = resolveFreshElement(elements, node, wireRef);
			const role = toOptionalString(fresh?.role) ?? node.role;
			const subrole = toOptionalString(fresh?.subrole) ?? node.subrole;
			if (node.secure || isSecureRole(role, subrole)) {
				throw new CuaDriverRpcError("Refers to a secure text field; refusing to read its value", "secure_text_unreadable");
			}
			let value: string | undefined;
			if (fresh && typeof fresh.value === "string") value = fresh.value;
			else if (node.value.length > 0) value = node.value;
			else if (TEXT_INPUT_ROLES.has(role) || node.isTextInput) value = "";
			if (value === undefined) {
				throw new CuaDriverRpcError("Element has no readable AXValue. Call snapshot/screenshot and choose a text-bearing ref.", "text_unavailable");
			}
			const offset = Math.max(0, Math.trunc(toFiniteNumber(request.offset, 0)));
			const limit = Math.max(1, Math.min(100_000, Math.trunc(toFiniteNumber(request.limit, 4_000))));
			const characters = Array.from(value);
			if (offset >= characters.length) {
				return { text: "", offset, limit, totalChars: characters.length, hasMore: false };
			}
			const end = Math.min(characters.length, offset + limit);
			return {
				text: characters.slice(offset, end).join(""),
				offset,
				limit,
				totalChars: characters.length,
				hasMore: end < characters.length,
			};
		},

		async waitFor(request: PlatformWaitForRequest, options: CuaDriverRequestOptions = {}): Promise<PlatformWaitForResponse> {
			const role = request.role?.trim() ?? "";
			const text = request.text?.trim().toLowerCase() ?? "";
			const value = request.value?.trim().toLowerCase() ?? "";
			if (!role && !text && !value) {
				throw new CuaDriverRpcError("cua-driver waitFor requires role, text, or value", "invalid_args");
			}
			const rawTimeout = toFiniteNumber(request.timeoutMs, 10_000);
			const timeoutMs = Math.max(100, Math.min(60_000, Math.trunc(rawTimeout)));
			const lookMeta = request.lookId ? deps.getLook(request.lookId) : undefined;
			let scopeNode: OutlineNode | undefined;
			if (request.scopeRef) {
				scopeNode = lookMeta ? resolveLookNode(lookMeta, request.scopeRef) : undefined;
				if (!scopeNode) {
					throw new CuaDriverRpcError("Condition scope ref is stale or outside the target root", "element_ref_invalid");
				}
			}
			const resolved = await deps.resolvePidWindow(request, options.signal);
			if (resolved.pid === undefined || resolved.windowId === undefined) {
				return { found: false, nodeCount: 0, reason: "window_not_found" } as PlatformWaitForResponse;
			}
			const pid = resolved.pid;
			const windowId = resolved.windowId;
			const deadline = Date.now() + timeoutMs;
			let lastCount = 0;
			while (true) {
				if (options.signal?.aborted) throw abortError();
				const remaining = deadline - Date.now();
				const requestTimeout = Math.max(250, Math.min(options.timeoutMs ?? 5_000, Math.max(250, remaining + 250)));
				let elements: RawCuaElement[] | undefined;
				let missingWindow = false;
				try {
					elements = await readWindowElements(client, pid, windowId, { signal: options.signal, timeoutMs: requestTimeout });
				} catch (error) {
					if (error instanceof Error && /aborted/i.test(error.message)) throw error;
					if (options.signal?.aborted) throw abortError();
					const exists = await windowExists(client, pid, windowId, options);
					if (!exists) missingWindow = true;
					else throw error;
				}
				if (missingWindow) {
					if (request.gone) return { found: true, gone: true, nodeCount: 0 };
					return { found: false, nodeCount: 0, reason: "window_not_found" } as PlatformWaitForResponse;
				}
				if (lookMeta && elements) refreshLookTokens(lookMeta, elements);
				const candidates = scopeCandidates(elements ?? [], request.scopeExact === true, scopeNode);
				lastCount = candidates.length;
				const matched = candidates.some((element) => matchesWaitCondition(element, { role, text, value }));
				if (request.gone) {
					if (!matched) return { found: true, gone: true, nodeCount: lastCount };
				} else if (matched) {
					return { found: true, nodeCount: lastCount };
				}
				const left = deadline - Date.now();
				if (left <= 0) return { found: false, timedOut: true, nodeCount: lastCount };
				await sleep(Math.min(200, left), options.signal);
			}
		},

		async inspectOpenTarget(request: { lookId: string; pid: number; ref: string }, options: CuaDriverRequestOptions = {}): Promise<OpenTarget> {
			if (options.signal?.aborted) throw abortError();
			const meta = deps.getLook(request.lookId);
			if (!meta) throw new CuaDriverRpcError("Open target observation expired", "stale_look");
			if (meta.pid !== undefined && meta.pid !== request.pid) {
				throw new CuaDriverRpcError("Open target is not an AXOpen element of this app", "stale_ref");
			}
			const node = resolveLookNode(meta, request.ref);
			const wireRef = node?.wireRef ?? wireToken(request.ref);
			if (!node && !wireRef) throw new CuaDriverRpcError("Open target is stale", "stale_ref");
			const elements = await freshElementsForLook(meta, options);
			refreshLookTokens(meta, elements);
			const fresh = node ? resolveFreshElement(elements, node, wireRef) : (wireRef ? elements.find((element) => element.element_token === wireRef) : undefined);
			const actions = fresh?.actions ?? node?.actions ?? [];
			const url = typeof fresh?.url === "string" && fresh.url.length > 0 ? fresh.url : undefined;
			const supportsOpen = actions.includes("AXOpen");
			if (!supportsOpen && url === undefined) {
				throw new CuaDriverRpcError("Open target is not an AXOpen element of this app", "stale_ref");
			}
			return await inspectOpenTargetUrl(url);
		},
	};
}
