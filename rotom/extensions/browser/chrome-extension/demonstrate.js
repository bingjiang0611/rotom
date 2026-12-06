// Demonstration recording: capture what a person actually does in a tab, as steps.
//
// The recorder runs in an isolated world with capture-phase listeners on `document`, so it
// sees the real events the page received without touching page globals or requiring scripting
// permission. Every step describes *how to find the element again* (role, name, selector)
// rather than an index, so the model can replay it with refs later.
//
// Redaction is decided in the page, before anything leaves it: a `type="password"` field, or a
// field whose name/id/autocomplete/placeholder/label looks like a one-time code, contributes
// `{redacted: true}` and no value at all. The relay never receives the characters.
//
// `installDemonstrationRecorderV1` and `dumpDemonstrationRecorderV1` run in the page, so they
// stay self-contained: their only input is the plain options object.

export const DEMONSTRATION_MAX_STEPS_V1 = 100;
export const MAX_DEMONSTRATION_STEP_BYTES_V1 = 512;
export const DEMONSTRATION_DEFAULT_WAIT_MS_V1 = 120_000;
export const DEMONSTRATION_MAX_WAIT_MS_V1 = 600_000;
export const DEMONSTRATION_ACTIONS_V1 = Object.freeze(["click", "type", "check", "select", "navigate"]);
export const DEMONSTRATION_MAX_SELECTOR_CHARS_V1 = 160;
export const DEMONSTRATION_MAX_NAME_CHARS_V1 = 80;

/** Field names that hold a code a person reads off another device. */
export const DEMONSTRATION_SENSITIVE_PATTERN_V1 = "(otp|totp|2fa|mfa|one[-_ ]?time|verification[-_ ]?code|auth(?:entication)?[-_ ]?code|security[-_ ]?code|passcode|\\bpin\\b)";

/** Clamp the recording budget; `0` is not a demonstration. */
export function demonstrationWaitMsV1(value) {
	if (!Number.isInteger(value)) return DEMONSTRATION_DEFAULT_WAIT_MS_V1;
	return Math.min(Math.max(value, 5_000), DEMONSTRATION_MAX_WAIT_MS_V1);
}

/**
 * Merge adjacent typing into one step. A person types character by character; the model needs
 * one `type` step with the final value, not thirty with prefixes. Two inputs are the same step
 * only when they target the same selector and no other action happened in between.
 */
export function mergeDemonstrationStepsV1(steps) {
	const merged = [];
	for (const step of Array.isArray(steps) ? steps : []) {
		const previous = merged[merged.length - 1];
		if (step.action === "type" && previous?.action === "type" && previous.selector === step.selector) {
			previous.value = step.value;
			previous.redacted = step.redacted === true;
			previous.count = (previous.count ?? 1) + (step.count ?? 1);
			previous.at = step.at;
			continue;
		}
		if (previous !== undefined) delete previous.count;
		merged.push({ ...step });
	}
	if (merged.length > 0) delete merged[merged.length - 1].count;
	return merged.slice(0, DEMONSTRATION_MAX_STEPS_V1);
}

/** Steps from several frames share no clock, so order them by the page-side timestamp. */
export function orderDemonstrationStepsV1(steps) {
	return (Array.isArray(steps) ? [...steps] : []).sort((left, right) => (left.at ?? 0) - (right.at ?? 0));
}

/** The expression installed in each frame: a recorder whose buffer is reachable by `dump`. */
export function installDemonstrationRecorderExpressionV1({ sensitivePattern, maxSteps } = {}) {
	const options = {
		sensitivePattern: typeof sensitivePattern === "string" && sensitivePattern.length > 0 ? sensitivePattern : DEMONSTRATION_SENSITIVE_PATTERN_V1,
		maxSteps: Number.isInteger(maxSteps) && maxSteps > 0 ? Math.min(maxSteps, DEMONSTRATION_MAX_STEPS_V1) : DEMONSTRATION_MAX_STEPS_V1,
		maxNameChars: DEMONSTRATION_MAX_NAME_CHARS_V1,
		maxSelectorChars: DEMONSTRATION_MAX_SELECTOR_CHARS_V1,
	};
	return `(${installDemonstrationRecorderV1.toString()})(${JSON.stringify(options)})`;
}

/** Reads the steps and removes every listener; safe to call on a frame with no recorder. */
export function dumpDemonstrationRecorderExpressionV1() {
	return `(${dumpDemonstrationRecorderV1.toString()})()`;
}

/**
 * Runs in the page. Self-contained by contract: no imports, no module scope.
 * @param {{sensitivePattern: string, maxSteps: number, maxNameChars: number, maxSelectorChars: number}} options
 */
export function installDemonstrationRecorderV1(options) {
	const previous = window.__rotomDemonstration;
	if (previous && typeof previous.dispose === "function") previous.dispose();
	const patterns = new RegExp(options.sensitivePattern, "iu");
	const state = { steps: [], pending: undefined, disposed: false };
	const text = (value, max) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, max) : "";
	const attribute = (element, name) => {
		const value = element.getAttribute ? element.getAttribute(name) : null;
		return typeof value === "string" ? value : "";
	};
	const selectorFor = (element) => {
		const id = attribute(element, "id");
		if (/^[A-Za-z][\w:-]{0,63}$/u.test(id)) return `#${id}`;
		for (const name of ["data-testid", "data-test", "name", "aria-label", "placeholder"]) {
			const value = attribute(element, name);
			if (value.length > 0 && value.length <= 64) return `[${name}="${value.replace(/["\\]/gu, "")}"]`;
		}
		const parts = [];
		let node = element;
		for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth += 1) {
			const tag = node.tagName.toLowerCase();
			const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [node];
			parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
			node = node.parentElement;
		}
		return parts.join(" > ").slice(0, options.maxSelectorChars);
	};
	const roleFor = (element) => {
		const explicit = attribute(element, "role");
		if (explicit.length > 0) return explicit.slice(0, 32);
		const tag = element.tagName.toLowerCase();
		const type = (element.type ?? "").toLowerCase();
		if (tag === "button") return "button";
		if (tag === "a") return "link";
		if (tag === "select") return "combobox";
		if (tag === "textarea") return "textbox";
		if (tag === "input") {
			if (type === "checkbox") return "checkbox";
			if (type === "radio") return "radio";
			if (type === "submit" || type === "button") return "button";
			return "textbox";
		}
		return tag.slice(0, 32);
	};
	const nameFor = (element) => {
		const candidates = [attribute(element, "aria-label"), element.innerText, attribute(element, "placeholder"), attribute(element, "title"), attribute(element, "alt"), attribute(element, "value")];
		for (const candidate of candidates) {
			const value = text(candidate, options.maxNameChars);
			if (value.length > 0) return value;
		}
		return "";
	};
	// The value never leaves the page for a secret field; only the fact that one was filled.
	const isSensitive = (element) => {
		const tag = element.tagName.toLowerCase();
		if (tag !== "input" && tag !== "textarea" && tag !== "select") return false;
		if ((element.type ?? "").toLowerCase() === "password") return true;
		const haystack = [attribute(element, "type"), attribute(element, "name"), attribute(element, "id"), attribute(element, "autocomplete"), attribute(element, "placeholder"), attribute(element, "aria-label")].join(" ");
		return patterns.test(haystack);
	};
	const describe = (element) => ({ role: roleFor(element), name: nameFor(element), selector: selectorFor(element) });
	const push = (step) => {
		if (state.disposed || state.steps.length >= options.maxSteps) return;
		state.steps.push({ ...step, at: Date.now() });
	};
	const flush = () => {
		if (state.pending === undefined) return;
		push(state.pending);
		state.pending = undefined;
	};
	const onClick = (event) => {
		if (event.isTrusted !== true) return;
		const target = event.target;
		if (!target || target.nodeType !== 1) return;
		flush();
		push({ action: "click", ...describe(target) });
	};
	const onInput = (event) => {
		if (event.isTrusted !== true) return;
		const target = event.target;
		if (!target || target.nodeType !== 1) return;
		const secret = isSensitive(target);
		const facts = describe(target);
		const value = secret ? undefined : text(target.value, 200);
		if (state.pending && state.pending.action === "type" && state.pending.selector === facts.selector) {
			state.pending.value = value;
			state.pending.redacted = secret;
			state.pending.count += 1;
			return;
		}
		flush();
		state.pending = { action: "type", ...facts, ...(secret ? { redacted: true } : { value }), count: 1 };
	};
	const onChange = (event) => {
		if (event.isTrusted !== true) return;
		const target = event.target;
		if (!target || target.nodeType !== 1) return;
		flush();
		const secret = isSensitive(target);
		const type = (target.type ?? "").toLowerCase();
		const action = target.tagName.toLowerCase() === "select" ? "select" : type === "checkbox" || type === "radio" ? "check" : "type";
		push({ action, ...describe(target), ...(secret ? { redacted: true } : { value: text(target.value, 200) }), ...(action === "check" ? { checked: target.checked === true } : {}) });
	};
	const listeners = [["click", onClick], ["input", onInput], ["change", onChange]];
	const dispose = () => {
		if (state.disposed) return;
		state.disposed = true;
		for (const [type, listener] of listeners) {
			try { document.removeEventListener(type, listener, true); }
			catch { /* the document went away with a navigation */ }
		}
	};
	for (const [type, listener] of listeners) document.addEventListener(type, listener, true);
	window.__rotomDemonstration = { state, dispose };
	return true;
}

/**
 * Runs in the page. Flushes the pending typing step, stops listening, and hands back the
 * steps. The recorder is removed so a later navigation cannot double-record.
 */
export function dumpDemonstrationRecorderV1() {
	const recorder = window.__rotomDemonstration;
	if (!recorder || !recorder.state) return { steps: [] };
	const state = recorder.state;
	if (state.pending) {
		state.steps.push({ ...state.pending, at: Date.now() });
		state.pending = undefined;
	}
	const steps = state.steps
		.slice(0, 100)
		.map((step) => ({ ...step, ...(step.count !== undefined ? { count: step.count } : {}) }));
	try { recorder.dispose(); }
	catch { /* already detached */ }
	delete window.__rotomDemonstration;
	return { steps };
}