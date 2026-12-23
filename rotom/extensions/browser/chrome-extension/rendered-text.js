function shadowTextParts(root) {
	const chunks = [];
	const seenShadows = new Set();
	const visit = (node) => {
		if (!node) return;
		if (node.nodeType === 3) { if (node.nodeValue) chunks.push(node.nodeValue); return; }
		const tag = node.tagName ? String(node.tagName).toUpperCase() : "";
		if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(tag)) return;
		let shadow; try { shadow = node.shadowRoot; } catch { shadow = undefined; }
		if (shadow && !seenShadows.has(shadow)) { seenShadows.add(shadow); visitShadow(shadow); }
		const children = node.childNodes ? Array.from(node.childNodes) : node.children ? Array.from(node.children) : [];
		for (const child of children) visit(child);
	};
	const visitShadow = (shadow) => {
		const children = shadow.childNodes ? Array.from(shadow.childNodes) : shadow.children ? Array.from(shadow.children) : [];
		for (const child of children) visit(child);
		let nested = []; try { nested = Array.from(shadow.querySelectorAll ? shadow.querySelectorAll("*") : []); } catch { nested = []; }
		for (const el of nested) {
			let inner; try { inner = el.shadowRoot; } catch { inner = undefined; }
			if (inner && !seenShadows.has(inner)) { seenShadows.add(inner); visitShadow(inner); }
		}
	};
	let elements = []; try { elements = Array.from(root?.querySelectorAll ? root.querySelectorAll("*") : []); } catch { elements = []; }
	for (const el of elements) {
		let shadow; try { shadow = el.shadowRoot; } catch { shadow = undefined; }
		if (!shadow || seenShadows.has(shadow)) continue;
		seenShadows.add(shadow);
		visitShadow(shadow);
	}
	return chunks.join(" ").replace(/\s+/gu, " ").trim();
}

export function collectRenderedText(rootWindow = window, scopeSelector) {
	const shadowText = (root) => {
		const chunks = [];
		const seenShadows = new Set();
		const visit = (node) => {
			if (!node) return;
			if (node.nodeType === 3) { if (node.nodeValue) chunks.push(node.nodeValue); return; }
			const tag = node.tagName ? String(node.tagName).toUpperCase() : "";
			if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(tag)) return;
			let shadow; try { shadow = node.shadowRoot; } catch { shadow = undefined; }
			if (shadow && !seenShadows.has(shadow)) { seenShadows.add(shadow); visitShadow(shadow); }
			const children = node.childNodes ? Array.from(node.childNodes) : node.children ? Array.from(node.children) : [];
			for (const child of children) visit(child);
		};
		const visitShadow = (shadow) => {
			const children = shadow.childNodes ? Array.from(shadow.childNodes) : shadow.children ? Array.from(shadow.children) : [];
			for (const child of children) visit(child);
			let nested = []; try { nested = Array.from(shadow.querySelectorAll ? shadow.querySelectorAll("*") : []); } catch { nested = []; }
			for (const el of nested) {
				let inner; try { inner = el.shadowRoot; } catch { inner = undefined; }
				if (inner && !seenShadows.has(inner)) { seenShadows.add(inner); visitShadow(inner); }
			}
		};
		let elements = []; try { elements = Array.from(root?.querySelectorAll ? root.querySelectorAll("*") : []); } catch { elements = []; }
		for (const el of elements) {
			let shadow; try { shadow = el.shadowRoot; } catch { shadow = undefined; }
			if (!shadow || seenShadows.has(shadow)) continue;
			seenShadows.add(shadow);
			visitShadow(shadow);
		}
		return chunks.join(" ").replace(/\s+/gu, " ").trim();
	};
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
		if (shadowTextValue && !text.includes(shadowTextValue)) parts.push(shadowTextValue);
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

export { shadowTextParts };
