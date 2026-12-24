// // Scroll-end full document read: per-container scrolling and coverage evidence.
import { createIsolatedContextV1, evaluateIsolatedV1, fullReadCoverage, fullReadScrollStep, mergeRenderedText, sanitizeExtractDataV1, scrollTargetState, scrollTargetTo, scrollableTextTargets } from "./full-read.js";
import { operationChrome } from "./operation-chrome.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { attach, childSessionEntries } from "./relay-attach.js";
import { waitForVisiblePage, withFocusEmulation } from "./relay-dispatch.js";
import { FULL_READ_COMMAND_WAIT_MS, FULL_READ_MAX_CHARACTERS, FULL_READ_MAX_STEPS, FULL_READ_MAX_TARGETS, FULL_READ_RENDER_POLL_MS, FULL_READ_RENDER_STABLE_PASSES, FULL_READ_RENDER_WAIT_MS, FULL_READ_SCROLL_WAIT_MS, FULL_READ_STATIC_STEPS, MAX_TEXT_NODES } from "./relay-limits.js";
import { observationValue, renderedTextNodes } from "./relay-observation.js";
import { delay, record, safeString } from "./relay-shared.js";
import { owned } from "./relay-state.js";

export async function scopedDebuggerCommandWithin(debuggee, method, parameters, deadlineMs = FULL_READ_COMMAND_WAIT_MS, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	const result = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, method, parameters), deadlineMs);
	assertOperation();
	return result.ok ? result.value : undefined;
}

export async function fullRenderedTextSource(debuggee, scopeId, remainingSteps, assertOperation) {
	const debuggerCommandWithin = (debuggee, method, parameters, deadlineMs) => scopedDebuggerCommandWithin(debuggee, method, parameters, deadlineMs, assertOperation);
	const objectGroup = `rotom-full-read-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	let scanSteps = 0;
	let scannedContainers = 0;
	let scrolledContainers = 0;
	let endReached = true;
	let text = "";
	let truncated = false;
	try {
		const evaluated = await debuggerCommandWithin(debuggee, "Runtime.evaluate", {
			expression: `(${scrollableTextTargets.toString()})(document, ${FULL_READ_MAX_TARGETS})`,
			returnByValue: false,
			objectGroup,
		});
		const targetsObjectId = evaluated?.result?.objectId;
		if (typeof targetsObjectId !== "string") return { scopeId, text: "", endReached: false, truncated: false, scanSteps, scannedContainers, scrolledContainers };
		const lengthResult = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", {
			objectId: targetsObjectId,
			functionDeclaration: "function(){return {length:this.length,truncated:this.truncated===true};}",
			returnByValue: true,
		});
		const discovered = lengthResult?.result?.value;
		truncated ||= !record(discovered) || discovered.truncated === true;
		const targetCount = Math.max(0, Math.min(Number(discovered?.length) || 0, FULL_READ_MAX_TARGETS));
		for (let index = 0; index < targetCount && scanSteps < remainingSteps; index += 1) {
			const targetResult = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", {
				objectId: targetsObjectId,
				arguments: [{ value: index }],
				functionDeclaration: "function(index){return this[index];}",
				returnByValue: false,
			});
			const targetObjectId = targetResult?.result?.objectId;
			if (typeof targetObjectId !== "string") { endReached = false; continue; }
			const original = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", { objectId: targetObjectId, functionDeclaration: scrollTargetState.toString(), returnByValue: true });
			if (!record(original?.result?.value)) { endReached = false; continue; }
			const originalTop = Number(original.result.value.top) || 0;
			let rendered = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", { objectId: targetObjectId, arguments: [{ value: 0 }], functionDeclaration: scrollTargetTo.toString(), returnByValue: true, awaitPromise: true }, FULL_READ_SCROLL_WAIT_MS);
			await delay(FULL_READ_RENDER_WAIT_MS);
			scannedContainers += 1;
			let targetComplete = false;
			let targetMoved = false;
			let targetScrollable = false;
			let stableEndPasses = 0;
			let previousHeight = -1;
			let previousTop = -1;
			let previousClientHeight = 0;
			let settledState;
			// Whether this container renders late is discovered from the first step and then
			// reused: a static document must not pay the render window on every scroll, and a
			// virtual list must not be declared settled before it painted the new rows.
			let containerRendersLate;
			let stepsWithoutChange = 0;
			let unconfirmedRender = false;
			const settleAfterScroll = async (reference) => {
				const settleStartedAt = Date.now();
				let text = typeof reference.text === "string" ? reference.text : undefined;
				let scrollHeight = Number(reference.scrollHeight) || 0;
				let sawChange = false;
				let stablePasses = 0;
				let latest;
				for (;;) {
					await delay(FULL_READ_RENDER_POLL_MS);
					const probed = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", { objectId: targetObjectId, functionDeclaration: scrollTargetState.toString(), returnByValue: true });
					const value = probed?.result?.value;
					if (!record(value)) return { state: latest, settled: false, sawChange: false };
					latest = value;
					const nextText = typeof value.text === "string" ? value.text : text;
					const nextHeight = Number(value.scrollHeight) || 0;
					if (nextText !== text || nextHeight !== scrollHeight) { sawChange = true; stablePasses = 0; } else stablePasses += 1;
					text = nextText;
					scrollHeight = nextHeight;
					// Changed, then held still: this step's content finished painting.
					if (sawChange && stablePasses >= FULL_READ_RENDER_STABLE_PASSES) { containerRendersLate = true; return { state: latest, settled: true, sawChange: true }; }
					// Already known to be static: nothing more is coming, so stop paying for it.
					if (!sawChange && containerRendersLate === false && stablePasses >= 1) return { state: latest, settled: true, sawChange: false };
					if (Date.now() - settleStartedAt >= FULL_READ_RENDER_WAIT_MS) {
						if (containerRendersLate === undefined) containerRendersLate = sawChange;
						// A container known to render late that changed nothing in the whole
						// window may still be painting: report the step as unproven instead of
						// claiming the read covered it.
						return { state: latest, settled: sawChange || containerRendersLate === false, sawChange };
					}
				}
			};
			for (;;) {
				if (scanSteps >= remainingSteps || typeof rendered?.result?.value !== "number") break;
				let state;
				if (settledState !== undefined) { state = settledState; settledState = undefined; }
				else state = (await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", { objectId: targetObjectId, functionDeclaration: scrollTargetState.toString(), returnByValue: true }))?.result?.value;
				if (!record(state)) break;
				scanSteps += 1;
				const top = Number(state.top) || 0;
				const clientHeight = Number(state.clientHeight) || 0;
				const scrollHeight = Number(state.scrollHeight) || 0;
				targetScrollable ||= scrollHeight - clientHeight > 2;
				targetMoved ||= previousTop >= 0 && top > previousTop + 1;
				// Observe the start and overlapping progress, not just a dispatched
				// scroll request: snapping or a refused reset can skip unseen content.
				if (previousTop < 0 ? Math.abs(top) > 1 : top < previousTop - 1 || top > previousTop + previousClientHeight + 1) break;
				const merged = mergeRenderedText(text, typeof state.text === "string" ? state.text : "", FULL_READ_MAX_CHARACTERS);
				text = merged.text;
				truncated ||= merged.truncated;
				const atEnd = clientHeight <= 0 || top + clientHeight >= scrollHeight - 2;
				if (atEnd) {
					stableEndPasses = scrollHeight === previousHeight ? stableEndPasses + 1 : 0;
					if (stableEndPasses >= 2) { targetComplete = !targetScrollable || targetMoved; break; }
				} else stableEndPasses = 0;
				const step = fullReadScrollStep(clientHeight);
				const nextTop = Math.min(Math.max(0, scrollHeight - clientHeight), top + step);
				if (!atEnd && (nextTop <= top + 1 || top === previousTop)) break;
				previousHeight = scrollHeight;
				previousTop = top;
				previousClientHeight = clientHeight;
				rendered = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", { objectId: targetObjectId, arguments: [{ value: nextTop }], functionDeclaration: scrollTargetTo.toString(), returnByValue: true, awaitPromise: true }, FULL_READ_SCROLL_WAIT_MS);
				const settled = await settleAfterScroll(state);
				settledState = settled.state;
				// One step that happened to change something (a late font, a lazy image) must
				// not condemn a static document to the full window for every later step, so a
				// run of unchanged steps hands it back to the fast path.
				stepsWithoutChange = settled.sawChange ? 0 : stepsWithoutChange + 1;
				if (stepsWithoutChange >= FULL_READ_STATIC_STEPS) containerRendersLate = false;
				if (!settled.settled) {
					// The last step has no more content to paint, so "nothing changed" is the
					// expected answer there and must not be read as a missed render.
					const observed = settled.state ?? state;
					const observedAtEnd = (Number(observed.clientHeight) || 0) <= 0 || (Number(observed.top) || 0) + (Number(observed.clientHeight) || 0) >= (Number(observed.scrollHeight) || 0) - 2;
					if (!observedAtEnd) unconfirmedRender = true;
				}
			}
			if (targetMoved) scrolledContainers += 1;
			endReached &&= targetComplete && !unconfirmedRender;
			const restored = await debuggerCommandWithin(debuggee, "Runtime.callFunctionOn", { objectId: targetObjectId, arguments: [{ value: originalTop }], functionDeclaration: scrollTargetTo.toString(), returnByValue: true, awaitPromise: true });
			if (typeof restored?.result?.value !== "number" || Math.abs(restored.result.value - originalTop) > 1) endReached = false;
		}
		if (targetCount === 0) endReached = false;
		return { scopeId, text, endReached, truncated, scanSteps, scannedContainers, scrolledContainers };
	} finally {
		await debuggerCommandWithin(debuggee, "Runtime.releaseObjectGroup", { objectGroup }, 300);
	}
}

export async function fullObservation(name, item, assertOperation) {
	const chrome = operationChrome(globalThis.chrome, assertOperation);
	await attach(item, assertOperation);
	const tab = await chrome.tabs.get(item.tabId);
	if (!tab || tab.id !== item.tabId) throw new Error("owned tab lost");
	// Reuse the background interaction primitive: allow rendering without selecting
	// the tab or focusing its window. Each scroll also proves a rendered frame.
	return withFocusEmulation({ tabId: item.tabId }, async () => {
		await waitForVisiblePage(item, assertOperation);
		const root = await fullRenderedTextSource({ tabId: item.tabId }, "r", FULL_READ_MAX_STEPS, assertOperation);
		let remainingSteps = Math.max(0, FULL_READ_MAX_STEPS - root.scanSteps);
		const sources = [root];
		let framesComplete = true;
		for (const entry of childSessionEntries(item.tabId)) {
			if (remainingSteps <= 0) { framesComplete = false; break; }
			const ready = await valueWithinRelayDeadline(entry.ready, 500);
			if (!ready.ok) { framesComplete = false; continue; }
			const child = await fullRenderedTextSource({ tabId: item.tabId, sessionId: entry.sessionId }, entry.scopeId, remainingSteps, assertOperation);
			remainingSteps = Math.max(0, remainingSteps - child.scanSteps);
			sources.push(child);
		}
		assertOperation();
		let combined = "";
		let truncated = false;
		for (const source of sources) {
			const merged = mergeRenderedText(combined, source.text, FULL_READ_MAX_CHARACTERS);
			combined = merged.text;
			truncated ||= source.truncated || merged.truncated;
		}
		const text = renderedTextNodes(item, [{ scopeId: "full", text: combined }], MAX_TEXT_NODES);
		truncated ||= text.truncated;
		item.lastObservationNodes = text.nodes;
		return observationValue(name, item, tab, text.nodes, truncated, fullReadCoverage(sources, truncated, FULL_READ_MAX_STEPS, framesComplete));
	}, assertOperation);
}

export function structuredExtract(kind, selector) {
	const root = (selector && document.querySelector(selector)) || document;
	const limit = 200;
	const text = (el, max = 200) => (el?.innerText ?? el?.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, max);
	if (kind === "table") return Array.from(root.querySelectorAll("table")).slice(0, 20).map((table) => ({
		caption: text(table.querySelector("caption"), 120),
		headers: Array.from(table.querySelectorAll("thead tr:last-child th, tr:first-child th")).slice(0, 20).map((cell) => text(cell, 120)),
		rows: Array.from(table.querySelectorAll("tbody tr")).slice(0, limit).map((row) => Array.from(row.querySelectorAll("th,td")).slice(0, 20).map((cell) => text(cell, 200))),
	}));
	if (kind === "links") return Array.from(root.querySelectorAll("a[href]")).slice(0, limit).map((link) => ({ text: text(link, 120), href: link.href }));
	if (kind === "forms") return Array.from(root.querySelectorAll("form")).slice(0, 20).map((form) => ({
		action: form.action, method: form.method,
		fields: Array.from(form.querySelectorAll("input,select,textarea,button")).slice(0, 50).map((field) => ({
			tag: field.tagName.toLowerCase(), type: field.type || undefined, name: field.name || undefined, id: field.id || undefined,
			label: text(field.labels?.[0], 120) || field.getAttribute("aria-label") || undefined,
			autocomplete: field.getAttribute("autocomplete") || undefined,
			...((["password", "hidden", "file"].includes((field.type || "").toLowerCase()) || /(password|otp|secret|token|cvv|cvc)/iu.test(`${field.name ?? ""} ${field.id ?? ""} ${field.getAttribute("autocomplete") ?? ""}`)) ? {} : { value: field.value || undefined }),
			placeholder: field.getAttribute("placeholder") || undefined, required: field.required || undefined,
		})),
	}));
	if (kind === "list") return Array.from(root.querySelectorAll("ul,ol")).slice(0, 20).map((list) => ({
		ordered: list.tagName.toLowerCase() === "ol",
		items: Array.from(list.children).filter((child) => child.tagName === "LI").slice(0, limit).map((item) => text(item, 300)),
	}));
	return null;
}

export function waitPredicate(input) {
	const { state, selector, text } = input;
	const visible = (element) => {
		if (!element) return false;
		const style = getComputedStyle(element);
		if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
		const rect = element.getBoundingClientRect();
		return rect.width > 0 && rect.height > 0;
	};
	if (state === "ready") return document.readyState === "complete";
	if (state === "visible") return Boolean(selector) && Array.from(document.querySelectorAll(selector)).some(visible);
	if (state === "hidden") return !selector || !Array.from(document.querySelectorAll(selector)).some(visible);
	const bodyText = (document.body?.innerText || "").toLowerCase();
	if (state === "text") return Boolean(text) && bodyText.includes(text.toLowerCase());
	if (state === "gone") return !text || !bodyText.includes(text.toLowerCase());
	return false;
}

const EXTRACT_KINDS_V1 = ["table", "forms", "links", "list"];
const WAIT_STATES_V1 = ["visible", "hidden", "text", "gone", "ready"];
const MAX_WAIT_FOR_MS_V1 = 30_000;

export async function handleExtractOperationV1(state, payload, assertOperation) {
	const { name, item } = owned(state, payload.tabName);
	if (!EXTRACT_KINDS_V1.includes(payload.extract)) throw new Error("extract kind invalid");
	const selector = payload.selector === undefined ? undefined : safeString(payload.selector, "selector", 256);
	if (payload.selector !== undefined && selector === undefined) throw new Error("extract selector invalid");
	await attach(item, assertOperation);
	const debuggee = { tabId: item.tabId };
	const chrome = globalThis.chrome;
	const evaluated = await evaluateIsolatedV1(chrome, debuggee, `(${structuredExtract.toString()})(${JSON.stringify(payload.extract)}, ${JSON.stringify(selector ?? null)})`, 6_000, assertOperation, {}, "rotom-extract");
	assertOperation();
	if (!evaluated.ok) throw new Error("extract timed out");
	if (evaluated.value?.exceptionDetails) throw new Error("extract failed on page");
	const value = evaluated.value?.result?.value;
	if (value === undefined || value === null) throw new Error("extract returned no data");
	const sanitized = sanitizeExtractDataV1(payload.extract, value);
	return { schemaVersion: 1, kind: "rotom-browser-extract", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, extract: payload.extract, data: sanitized.data, ...(sanitized.truncated ? { truncated: true } : {}) };
}

export async function handleWaitForOperationV1(state, payload, assertOperation) {
	const { name, item } = owned(state, payload.tabName);
	const waitState = payload.waitState === undefined ? "visible" : payload.waitState;
	if (!WAIT_STATES_V1.includes(waitState)) throw new Error("wait_for state invalid");
	const selector = payload.selector === undefined ? undefined : safeString(payload.selector, "selector", 256);
	if (payload.selector !== undefined && selector === undefined) throw new Error("wait_for selector invalid");
	const text = payload.text === undefined ? undefined : safeString(payload.text, "text", 512);
	if (payload.text !== undefined && text === undefined) throw new Error("wait_for text invalid");
	if ((waitState === "visible" || waitState === "hidden") && selector === undefined) throw new Error("wait_for visible/hidden requires selector");
	if ((waitState === "text" || waitState === "gone") && text === undefined) throw new Error("wait_for text/gone requires text");
	const timeoutMs = payload.timeoutMs === undefined ? 5_000 : Number(payload.timeoutMs);
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_FOR_MS_V1) throw new Error("wait_for timeoutMs invalid");
	await attach(item, assertOperation);
	const debuggee = { tabId: item.tabId };
	const chrome = globalThis.chrome;
	const worldState = {};
	const startedAt = Date.now();
	while (true) {
		assertOperation();
		const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt));
		const evaluated = await evaluateIsolatedV1(chrome, debuggee, `(${waitPredicate.toString()})(${JSON.stringify({ state: waitState, selector: selector ?? null, text: text ?? null })})`, Math.min(remaining, 1_000), assertOperation, worldState, "rotom-wait-for");
		assertOperation();
		if (evaluated.ok && !evaluated.value?.exceptionDetails && evaluated.value?.result?.value === true) {
			return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, state: waitState, matched: true, timedOut: false, elapsedMs: Date.now() - startedAt };
		}
		if (Date.now() - startedAt >= timeoutMs) {
			return { schemaVersion: 1, kind: "rotom-browser-wait-for", tabName: name, tabId: item.tabId, documentGeneration: item.documentGeneration, state: waitState, matched: false, timedOut: true, elapsedMs: Date.now() - startedAt };
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}
