import { valueWithinRelayDeadline } from "./relay-deadline.js";

/** Open shadow roots reachable from a document, bounded so a hostile page cannot fan out. */
export function openShadowRootsOfV1(root, maxRoots = 64) {
	const roots = [];
	const seen = new Set();
	const visit = (container) => {
		if (!container || seen.size >= maxRoots) return;
		let elements = [];
		try { elements = Array.from(container.querySelectorAll ? container.querySelectorAll("*") : []); } catch { return; }
		for (const element of elements) {
			if (seen.size >= maxRoots) return;
			let shadow; try { shadow = element.shadowRoot; } catch { shadow = undefined; }
			if (!shadow || seen.has(shadow)) continue;
			seen.add(shadow);
			roots.push(shadow);
			visit(shadow);
		}
	};
	visit(root);
	return roots;
}

// Serialized into the page with `.toString()`: every helper must stay nested here.
export function scrollableTextTargets(rootDocument = document, maxTargets = 3) {
	const openShadowRoots = (root, maxRoots = 64) => {
		const roots = [];
		const seen = new Set();
		const visit = (container) => {
			if (!container || seen.size >= maxRoots) return;
			let elements = [];
			try { elements = Array.from(container.querySelectorAll ? container.querySelectorAll("*") : []); } catch { return; }
			for (const element of elements) {
				if (seen.size >= maxRoots) return;
				let shadow; try { shadow = element.shadowRoot; } catch { shadow = undefined; }
				if (!shadow || seen.has(shadow)) continue;
				seen.add(shadow);
				roots.push(shadow);
				visit(shadow);
			}
		};
		visit(root);
		return roots;
	};
	const candidates = [];
	const seenElements = new Set();
	const seenDocuments = new Set();
	const documents = [rootDocument];
	const elements = [];
	let discoveryTruncated = false;
	for (let documentIndex = 0; documentIndex < documents.length && documentIndex < 8; documentIndex += 1) {
		const currentDocument = documents[documentIndex];
		if (!currentDocument || seenDocuments.has(currentDocument)) continue;
		seenDocuments.add(currentDocument);
		const root = currentDocument.scrollingElement;
		if (root) elements.push(root);
		const view = currentDocument.defaultView;
		const width = Math.max(1, Number(view?.innerWidth) || Number(root?.clientWidth) || 1);
		const height = Math.max(1, Number(view?.innerHeight) || Number(root?.clientHeight) || 1);
		// A short list can sit entirely between viewport sample rows. Inspect a
		// bounded set of semantic containers too, without walking every DOM node.
		const shadowRoots = openShadowRoots(currentDocument);
		const queryRoots = [currentDocument, ...shadowRoots];
		let landmarks = [];
		for (const queryRoot of queryRoots) {
			try { landmarks.push(...queryRoot.querySelectorAll('[role="list"],[role="grid"],[role="feed"],[role="tree"],[role="listbox"],main,aside')); } catch { /* detached or closed root */ }
		}
		discoveryTruncated ||= landmarks.length > 64;
		for (let index = 0; index < Math.min(landmarks.length, 64); index += 1) {
			for (let element = landmarks[index]; element; element = element.parentElement) elements.push(element);
		}
		for (const [xRatio, yRatio] of [[0.2, 0.25], [0.35, 0.25], [0.5, 0.25], [0.65, 0.25], [0.8, 0.25], [0.92, 0.25], [0.2, 0.5], [0.35, 0.5], [0.5, 0.5], [0.65, 0.5], [0.8, 0.5], [0.92, 0.5], [0.2, 0.75], [0.35, 0.75], [0.5, 0.75], [0.65, 0.75], [0.8, 0.75], [0.92, 0.75]]) {
			let hits = [];
			try { hits = currentDocument.elementsFromPoint(width * xRatio, height * yRatio); } catch {}
			for (const hit of hits) {
				for (let element = hit; element;) {
					elements.push(element);
					if (element.tagName === "IFRAME" || element.tagName === "FRAME") {
						try { if (element.contentDocument) documents.push(element.contentDocument); } catch {}
					}
					const parent = element.parentElement;
					if (parent) element = parent;
					else {
						let host;
						try { host = element.getRootNode?.()?.host; } catch {}
						element = host;
					}
				}
			}
		}
		let frames = [];
		for (const queryRoot of queryRoots) {
			try { frames.push(...queryRoot.querySelectorAll("iframe,frame")); } catch { /* detached or closed root */ }
		}
		for (const frame of frames) try { if (frame.contentDocument) documents.push(frame.contentDocument); } catch {}
	}
	discoveryTruncated ||= documents.some((entry) => !seenDocuments.has(entry));
	for (const element of elements) {
		if (!element || seenElements.has(element)) continue;
		seenElements.add(element);
		const ownerDocument = element.ownerDocument;
		const root = ownerDocument?.scrollingElement;
		const clientHeight = Number(element.clientHeight) || 0;
		const clientWidth = Number(element.clientWidth) || 0;
		const scrollHeight = Number(element.scrollHeight) || 0;
		const range = Math.max(0, scrollHeight - clientHeight);
		if (element !== root && (clientHeight < 120 || clientWidth < 160 || range < 8)) continue;
		let rect;
		try { rect = element.getBoundingClientRect(); } catch { continue; }
		if (element !== root && (!rect || rect.width < 160 || rect.height < 120 || rect.bottom <= 0 || rect.right <= 0)) continue;
		if (element !== root) {
			let overflowY = "";
			try { overflowY = ownerDocument?.defaultView?.getComputedStyle(element)?.overflowY ?? ""; } catch {}
			if (!/(?:auto|scroll|overlay)/u.test(overflowY)) continue;
		}
		const textLength = typeof element.innerText === "string" ? element.innerText.trim().length : 0;
		const area = Math.max(1, Math.min(clientWidth, 2_000) * Math.min(clientHeight, 2_000));
		const score = Math.max(1, range) * Math.log2(textLength + 2) * Math.sqrt(area);
		candidates.push({ element, score, range, textLength });
	}
	candidates.sort((left, right) => right.score - left.score || right.range - left.range || right.textLength - left.textLength);
	const limit = Math.max(1, Math.min(Number(maxTargets) || 1, 8));
	const targets = candidates.slice(0, limit).map((candidate) => candidate.element);
	targets.truncated = discoveryTruncated || candidates.length > limit;
	return targets;
}

/** Overlap between scroll steps. Smaller overlap means fewer round trips, but a page that
 * shifts while scrolling can then skip a line, so this stays close to a full screen. */
export function fullReadScrollStep(clientHeight) {
	return Math.max(1, Math.floor(clientHeight * 0.9));
}

/**
 * `maxSteps` is reported back but does not decide completeness: `endReached` already says
 * every container reached its end, so a read that used its whole step budget and also
 * reached the end is complete. Treating "spent the budget" as "unproven" made a document
 * that finished exactly at the ceiling report as unfinished.
 */
export function fullReadCoverage(sources, truncated, maxSteps, framesComplete) {
	const scanSteps = sources.reduce((sum, source) => sum + source.scanSteps, 0);
	const scannedContainers = sources.reduce((sum, source) => sum + source.scannedContainers, 0);
	const scrolledContainers = sources.reduce((sum, source) => sum + source.scrolledContainers, 0);
	return {
		contentCoverage: scrolledContainers > 0 ? "scroll-end" : "rendered-dom",
		contentComplete: scrolledContainers > 0 && framesComplete && sources.every((source) => source.endReached) && !truncated,
		scanSteps, scannedContainers, scrolledContainers,
	};
}

export function scrollTargetState() {
	const ownerDocument = this?.ownerDocument;
	const isRoot = ownerDocument?.scrollingElement === this;
	const textSource = isRoot ? ownerDocument?.body : this;
	let text = typeof textSource?.innerText === "string" ? textSource.innerText.trim() : "";
	const shadowText = (root) => {
		const MAX_NODES = 2000;
		const MAX_ROOTS = 32;
		const MAX_DEPTH = 128;
		const MAX_CHARS = 64 * 1024;
		const chunks = [];
		const seen = new Set();
		let visited = 0;
		let chars = 0;
		const visible = (node) => {
			if (node.hidden === true) return false;
			const view = ownerDocument?.defaultView || (typeof window !== "undefined" ? window : undefined);
			let style;
			try { style = view?.getComputedStyle ? view.getComputedStyle(node) : undefined; } catch { style = undefined; }
			if (!style) return true;
			return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && style.contentVisibility !== "hidden";
		};
		const pushText = (value) => {
			if (!value || chars >= MAX_CHARS) return;
			const capped = value.slice(0, Math.max(0, MAX_CHARS - chars));
			chunks.push(capped);
			chars += capped.length;
		};
		const walk = (node, depth) => {
			if (!node || visited >= MAX_NODES || chars >= MAX_CHARS || depth > MAX_DEPTH) return;
			visited += 1;
			if (node.nodeType === 3) { pushText(node.nodeValue); return; }
			const tag = node.tagName ? String(node.tagName).toUpperCase() : "";
			if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(tag)) return;
			if (node.nodeType === 1) {
				if (!visible(node)) return;
				let shadow; try { shadow = node.shadowRoot; } catch { shadow = undefined; }
				if (shadow) {
					if (!seen.has(shadow) && seen.size < MAX_ROOTS) {
						seen.add(shadow);
						walk(shadow, depth + 1);
					}
					return;
				}
			}
			if (tag === "SLOT") {
				let assigned = [];
				try { assigned = typeof node.assignedNodes === "function" ? Array.from(node.assignedNodes({ flatten: true })) : []; } catch { assigned = []; }
				if (assigned.length > 0) {
					for (const child of assigned) walk(child, depth + 1);
					return;
				}
			}
			const children = node.childNodes ? Array.from(node.childNodes) : node.children ? Array.from(node.children) : [];
			for (const child of children) walk(child, depth + 1);
		};
		walk(root, 0);
		return chunks.join(" ").replace(/\s+/gu, " ").trim();
	};
	try {
		const extra = shadowText(textSource);
		const compact = (value) => value.replace(/\s+/gu, "").trim();
		if (extra && !compact(text).includes(compact(extra))) text = [text, extra].filter(Boolean).join("\n");
	} catch { /* shadow text is additive; never break the read */ }
	return {
		top: Number(this?.scrollTop) || 0,
		clientHeight: Number(this?.clientHeight) || 0,
		scrollHeight: Number(this?.scrollHeight) || 0,
		text,
	};
}

export async function scrollTargetTo(top) {
	this.scrollTop = Math.max(0, Number(top) || 0);
	const view = this.ownerDocument.defaultView;
	// Background scrollTop can change without delivering scroll/RAF callbacks.
	// Do not let the reader treat a frozen renderer as a completed traversal.
	await new Promise((resolve) => view.requestAnimationFrame(() => view.requestAnimationFrame(resolve)));
	return Number(this.scrollTop) || 0;
}

export function mergeRenderedText(existing, sample, maxCharacters = 500_000) {
	const lines = (value) => String(value ?? "").replace(/\r\n?/gu, "\n").split("\n").map((line) => line.trim()).filter(Boolean);
	const current = lines(existing);
	const incoming = lines(sample);
	if (incoming.length === 0) return { text: current.join("\n"), truncated: false, addedLines: 0 };

	let contained = false;
	if (incoming.length <= current.length) {
		outer: for (let start = 0; start <= current.length - incoming.length; start += 1) {
			for (let index = 0; index < incoming.length; index += 1) if (current[start + index] !== incoming[index]) continue outer;
			contained = true;
			break;
		}
	}
	let added = contained ? [] : incoming;
	if (!contained && current.length > 0) {
		for (let overlap = Math.min(current.length, incoming.length); overlap > 0; overlap -= 1) {
			let matches = true;
			for (let index = 0; index < overlap; index += 1) {
				if (current[current.length - overlap + index] !== incoming[index]) { matches = false; break; }
			}
			if (matches) { added = incoming.slice(overlap); break; }
		}
	}
	const combined = [...current, ...added];
	let text = combined.join("\n");
	let truncated = false;
	if (text.length > maxCharacters) { text = text.slice(0, maxCharacters); truncated = true; }
	return { text, truncated, addedLines: added.length };
}

/** Isolated world so extract/wait_for cannot observe or call page globals. */
export async function createIsolatedContextV1(chrome, debuggee, worldName, assertOperation) {
	const tree = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.getFrameTree"), 4_000);
	const frameId = tree.ok ? tree.value?.frameTree?.frame?.id : undefined;
	if (typeof frameId !== "string") throw new Error("isolated frame unavailable");
	const created = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Page.createIsolatedWorld", { frameId, worldName }), 4_000);
	assertOperation();
	const contextId = created.ok ? created.value?.executionContextId : undefined;
	if (!Number.isSafeInteger(contextId)) throw new Error("isolated world unavailable");
	return contextId;
}

/** True only for the isolated-world destruction a navigation causes. Syntax errors from a
 *  bad selector are not a reason to mint a fresh world on every poll tick. */
export function isIsolatedWorldDestroyedV1(evaluated) {
	const details = evaluated?.ok ? evaluated.value?.exceptionDetails : undefined;
	if (!details || typeof details !== "object") return false;
	const exception = details.exception;
	const text = [
		typeof details.text === "string" ? details.text : "",
		typeof exception?.description === "string" ? exception.description : "",
		typeof exception?.className === "string" ? exception.className : "",
		typeof exception?.value === "string" ? exception.value : "",
	].join(" ");
	return /execution context was destroyed|cannot find context|context (?:not found|was destroyed)|inspected target navigated|target closed|frame (?:was removed|not found)/iu.test(text);
}

export async function evaluateIsolatedV1(chrome, debuggee, expression, budgetMs, assertOperation, state, worldName) {
	if (state.contextId === undefined) state.contextId = await createIsolatedContextV1(chrome, debuggee, worldName, assertOperation);
	let evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
		expression, contextId: state.contextId, returnByValue: true, awaitPromise: false, userGesture: false,
	}), budgetMs);
	if (isIsolatedWorldDestroyedV1(evaluated)) {
		// Navigation destroyed the isolated world; create a fresh one and retry this read-only probe once.
		state.contextId = await createIsolatedContextV1(chrome, debuggee, `${worldName}-${Date.now()}`, assertOperation);
		evaluated = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, "Runtime.evaluate", {
			expression, contextId: state.contextId, returnByValue: true, awaitPromise: false, userGesture: false,
		}), budgetMs);
	}
	return evaluated;
}

const EXTRACT_FIELD_BYTES_V1 = 2_048;
const EXTRACT_TOTAL_BYTES_V1 = 64 * 1024;
const textEncoderV1 = new TextEncoder();
function utf8LengthV1(value) { return textEncoderV1.encode(JSON.stringify(value) ?? "null").length; }
function truncateUtf8V1(text, maxBytes) {
	if (maxBytes <= 0) return "";
	if (textEncoderV1.encode(text).length <= maxBytes) return text;
	let result = "";
	let bytes = 0;
	for (const character of text) {
		const size = textEncoderV1.encode(character).length;
		if (bytes + size > maxBytes) break;
		result += character;
		bytes += size;
	}
	return result;
}
function safeDisplayUrlV1(value) {
	try {
		const url = new URL(value);
		if (url.search) url.search = "?<redacted>";
		if (url.hash) url.hash = "#<redacted>";
		return url.href;
	} catch { return undefined; }
}
function sensitiveFormFieldV1(field) {
	const type = typeof field?.type === "string" ? field.type.toLowerCase() : "";
	if (type === "password" || type === "hidden" || type === "file") return true;
	const autocomplete = typeof field?.autocomplete === "string" ? field.autocomplete.toLowerCase() : "";
	if (/(?:^|\s)(?:cc-|one[-_ ]?time[-_ ]?code|otp|current-password|new-password)/iu.test(autocomplete)) return true;
	const identity = `${field?.name ?? ""} ${field?.id ?? ""}`;
	if (/pass|secret|token|otp|cvv|cvc|auth|api[-_]?key|cardnumber|card[-_ ]?(?:number|num|csc|cvc|exp|holder|code)|credit[-_ ]?card|cc[-_](?:number|csc|exp|name|type)|social[-_ ]?security|security[-_ ]?code/iu.test(identity)) return true;
	return /(?:^|[^a-z])(?:card|pan|ssn|social)(?:[^a-z]|$)/iu.test(identity);
}
export function sanitizeExtractDataV1(extract, raw) {
	let truncated = false;
	let used = 0;
	const SKIP = Symbol("skip");
	const budget = EXTRACT_TOTAL_BYTES_V1 - 256;
	const account = (bytes) => { used += bytes; };
	const fitString = (value, key) => {
		if (used >= budget - 16) { truncated = true; return SKIP; }
		let text = value;
		if (key === "href" || key === "action") {
			const display = safeDisplayUrlV1(value);
			text = display === undefined ? "" : display;
		}
		const allowance = Math.min(EXTRACT_FIELD_BYTES_V1, Math.max(0, budget - used - 16));
		const capped = truncateUtf8V1(text, allowance);
		if (capped !== text) truncated = true;
		account(textEncoderV1.encode(capped).length + 6);
		return capped;
	};
	const walk = (value, key) => {
		if (typeof value === "string") return fitString(value, key);
		if (Array.isArray(value)) {
			const out = [];
			for (const item of value) {
				if (used >= budget - 16) { truncated = true; break; }
				account(1);
				const next = walk(item, undefined);
				if (next !== SKIP) out.push(next);
			}
			return out;
		}
		if (value !== null && typeof value === "object") {
			const out = {};
			for (const name of Object.keys(value)) {
				if (used >= budget - 16) { truncated = true; break; }
				account(textEncoderV1.encode(name).length + 6);
				if (extract === "forms" && name === "fields" && Array.isArray(value.fields)) {
					const fields = [];
					for (const field of value.fields) {
						if (used >= budget - 16) { truncated = true; break; }
						account(1);
						const copy = walk(field, undefined);
						if (copy !== SKIP) {
							if (sensitiveFormFieldV1(field)) delete copy.value;
							fields.push(copy);
						}
					}
					out.fields = fields;
					continue;
				}
				const next = walk(value[name], name);
				if (next !== SKIP) out[name] = next;
			}
			return out;
		}
		return value;
	};
	let data = walk(raw, undefined);
	if (data === SKIP) data = [];
	if (utf8LengthV1(data) > EXTRACT_TOTAL_BYTES_V1) {
		data = [];
		truncated = true;
	}
	return { data, truncated };
}
