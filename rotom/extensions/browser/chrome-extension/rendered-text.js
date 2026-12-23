/**
 * Collect rendered text plus bounded open-shadow-root text. Runs serialized in the page,
 * so every helper it calls must stay nested inside `collectRenderedText`.
 */
export function collectRenderedText(rootWindow = window, scopeSelector) {
	const MAX_SHADOW_NODES = 2000;
	const MAX_SHADOW_ROOTS = 32;
	const MAX_SHADOW_DEPTH = 128;
	const MAX_SHADOW_CHARS = 64 * 1024;
	const shadowText = (root) => {
		const chunks = [];
		const seenShadows = new Set();
		let visited = 0;
		let chars = 0;
		const visible = (node) => {
			if (node.hidden === true) return false;
			let style;
			try {
				const view = node.ownerDocument?.defaultView || rootWindow?.defaultView || rootWindow;
				style = view?.getComputedStyle ? view.getComputedStyle(node) : undefined;
			} catch { style = undefined; }
			if (!style) return true;
			return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && style.contentVisibility !== "hidden";
		};
		const pushText = (value) => {
			if (!value || chars >= MAX_SHADOW_CHARS) return;
			const capped = value.slice(0, Math.max(0, MAX_SHADOW_CHARS - chars));
			chunks.push(capped);
			chars += capped.length;
		};
		const walk = (node, depth) => {
			if (!node || visited >= MAX_SHADOW_NODES || chars >= MAX_SHADOW_CHARS || depth > MAX_SHADOW_DEPTH) return;
			visited += 1;
			if (node.nodeType === 3) { pushText(node.nodeValue); return; }
			const tag = node.tagName ? String(node.tagName).toUpperCase() : "";
			if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(tag)) return;
			if (node.nodeType === 1) {
				if (!visible(node)) return;
				let shadow; try { shadow = node.shadowRoot; } catch { shadow = undefined; }
				if (shadow) {
					if (!seenShadows.has(shadow) && seenShadows.size < MAX_SHADOW_ROOTS) {
						seenShadows.add(shadow);
						walk(shadow, depth + 1);
					}
					// A shadow root replaces the host's light children; slotted light nodes are
					// reached through <slot> below, so visiting them twice cannot happen.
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
	const compact = (value) => value.replace(/\s+/gu, "").trim();
	const documents = new Set();
	const parts = [];
	const visit = (candidate) => {
		let document;
		try { document = candidate.document; } catch { return; }
		if (!document || documents.has(document)) return;
		documents.add(document);
		let root = document.body;
		if (typeof scopeSelector === "string") {
			try { root = document.querySelector(scopeSelector) ?? document.body; } catch { root = document.body; }
		}
		const text = typeof root?.innerText === "string" ? root.innerText.trim() : "";
		if (text) parts.push(text);
		let shadowTextValue = "";
		try { shadowTextValue = shadowText(root); } catch { shadowTextValue = ""; }
		// innerText already includes composed/slotted shadow text; compare without whitespace
		// so a formatting difference does not append a duplicate block.
		if (shadowTextValue && !compact(text).includes(compact(shadowTextValue))) parts.push(shadowTextValue);
		let length = 0;
		try { length = candidate.frames.length; } catch { return; }
		for (let index = 0; index < length; index += 1) {
			try { visit(candidate.frames[index]); } catch { /* cross-origin frame is collected in its child CDP session */ }
		}
	};
	visit(rootWindow);
	return parts.join("\n\n").replace(/\n{3,}/gu, "\n\n").trim();
}

export function utf8TextChunks(value, maxBytes, maxChunks) {
	if (typeof value !== "string" || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || !Number.isSafeInteger(maxChunks) || maxChunks < 1) return { chunks: [], truncated: false };
	const encoder = new TextEncoder();
	const chunks = [];
	let current = "";
	let currentBytes = 0;
	let consumed = 0;
	for (const character of value) {
		const characterBytes = encoder.encode(character).length;
		if (current && currentBytes + characterBytes > maxBytes) {
			chunks.push(current);
			if (chunks.length >= maxChunks) return { chunks, truncated: true };
			current = "";
			currentBytes = 0;
		}
		current += character;
		currentBytes += characterBytes;
		consumed += character.length;
	}
	if (current) chunks.push(current);
	return { chunks, truncated: consumed < value.length };
}
