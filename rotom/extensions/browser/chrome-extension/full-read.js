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

export function scrollableTextTargets(rootDocument = document, maxTargets = 3) {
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
		const shadowRoots = openShadowRootsOfV1(currentDocument);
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
		const chunks = [];
		const seen = new Set();
		const walk = (node) => {
			if (!node) return;
			if (node.nodeType === 3) { if (node.nodeValue) chunks.push(node.nodeValue); return; }
			const tag = node.tagName ? String(node.tagName).toUpperCase() : "";
			if (["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(tag)) return;
			let shadow; try { shadow = node.shadowRoot; } catch { shadow = undefined; }
			if (shadow && !seen.has(shadow)) {
				seen.add(shadow);
				const children = shadow.childNodes ? Array.from(shadow.childNodes) : shadow.children ? Array.from(shadow.children) : [];
				for (const child of children) walk(child);
				let nested = []; try { nested = Array.from(shadow.querySelectorAll ? shadow.querySelectorAll("*") : []); } catch { nested = []; }
				for (const el of nested) { let inner; try { inner = el.shadowRoot; } catch { inner = undefined; } if (inner && !seen.has(inner)) { seen.add(inner); const kids = inner.childNodes ? Array.from(inner.childNodes) : []; for (const kid of kids) walk(kid); } }
			}
			const children = node.childNodes ? Array.from(node.childNodes) : node.children ? Array.from(node.children) : [];
			for (const child of children) walk(child);
		};
		let elements = []; try { elements = Array.from(root?.querySelectorAll ? root.querySelectorAll("*") : []); } catch { elements = []; }
		for (const el of elements) { let shadow; try { shadow = el.shadowRoot; } catch { shadow = undefined; } if (!shadow || seen.has(shadow)) continue; seen.add(shadow); const children = shadow.childNodes ? Array.from(shadow.childNodes) : shadow.children ? Array.from(shadow.children) : []; for (const child of children) walk(child); }
		return chunks.join(" ").replace(/\s+/gu, " ").trim();
	};
	try {
		const extra = shadowText(textSource);
		if (extra && !text.includes(extra)) text = [text, extra].filter(Boolean).join("\n");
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
