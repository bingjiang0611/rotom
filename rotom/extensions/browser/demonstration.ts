// Demonstration results: the steps a person performed, as validated data.
//
// The steps come from page-side recorders, so nothing here is trusted: each step is bounds
// checked, unknown actions are dropped, and a `redacted` step keeps no value even if the page
// sent one. The relay is supposed to redact before it reports, but a client that trusted it
// would be one bug away from putting a password in a transcript.
import { DEMONSTRATION_ACTIONS_V1, DEMONSTRATION_MAX_NAME_CHARS_V1, DEMONSTRATION_MAX_SELECTOR_CHARS_V1, DEMONSTRATION_MAX_STEPS_V1 } from "./chrome-extension/demonstrate.js";
import { BROWSER_HUMAN_DECISIONS_V1, canonicalBrowserUrlV1, record, safeDisplayUrlV1 } from "./browser-relay.ts";

export const BROWSER_DEMONSTRATION_CAPABILITY_V1 = "demonstration-recording" as const;

export interface BrowserDemonstrationStepV1 {
	action: (typeof DEMONSTRATION_ACTIONS_V1)[number];
	role?: string;
	name?: string;
	selector?: string;
	value?: string;
	redacted?: true;
	checked?: boolean;
	url?: string;
	at?: number;
}

export interface BrowserDemonstrationV1 {
	decision: (typeof BROWSER_HUMAN_DECISIONS_V1)[number];
	origin?: string;
	steps: BrowserDemonstrationStepV1[];
	truncated: boolean;
	waitedMs?: number;
	installations?: number;
}

const bounded = (value: unknown, max: number): string | undefined => typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;

function sanitizeStepV1(value: Record<string, unknown>): BrowserDemonstrationStepV1 | undefined {
	const action = DEMONSTRATION_ACTIONS_V1.find((candidate) => candidate === value.action);
	if (action === undefined) return undefined;
	const redacted = value.redacted === true;
	const step: BrowserDemonstrationStepV1 = { action };
	const role = bounded(value.role, 32);
	const name = bounded(value.name, DEMONSTRATION_MAX_NAME_CHARS_V1);
	const selector = bounded(value.selector, DEMONSTRATION_MAX_SELECTOR_CHARS_V1);
	if (role !== undefined) step.role = role;
	if (name !== undefined) step.name = name;
	if (selector !== undefined) step.selector = selector;
	// A redacted step never carries a value, whatever the page claimed.
	if (redacted) step.redacted = true;
	else {
		const plain = bounded(value.value, 200);
		if (action !== "click" && action !== "navigate" && plain !== undefined) step.value = plain;
	}
	if (action === "check" && typeof value.checked === "boolean") step.checked = value.checked;
	if (action === "navigate") {
		const url = typeof value.url === "string" ? (() => { try { return safeDisplayUrlV1(canonicalBrowserUrlV1(value.url)); } catch { return undefined; } })() : undefined;
		if (url !== undefined) step.url = url;
	}
	if (Number.isSafeInteger(value.at) && (value.at as number) > 0) step.at = value.at as number;
	return step;
}

/**
 * Validate a demonstration result. `truncated` is computed here, not reported by the relay:
 * a recording that hit the step cap must not read as a complete procedure.
 */
export function sanitizeBrowserDemonstrationV1(value: unknown): BrowserDemonstrationV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value) || value.kind !== "rotom-browser-demonstration") throw new Error("browser demonstration 无效");
	const decision = BROWSER_HUMAN_DECISIONS_V1.find((candidate) => candidate === value.decision);
	if (decision === undefined) throw new Error("browser demonstration decision 无效");
	const rawSteps = Array.isArray(value.steps) ? value.steps : [];
	const steps: BrowserDemonstrationStepV1[] = [];
	for (const raw of rawSteps.slice(0, DEMONSTRATION_MAX_STEPS_V1)) {
		if (!record(raw)) continue;
		const step = sanitizeStepV1(raw);
		if (step !== undefined) steps.push(step);
	}
	const origin = typeof value.origin === "string" && /^https?:\/\//u.test(value.origin) ? value.origin.slice(0, 256) : undefined;
	const waitedMs = Number.isSafeInteger(value.waitedMs) && (value.waitedMs as number) >= 0 ? value.waitedMs as number : undefined;
	const installations = Number.isSafeInteger(value.installations) && (value.installations as number) >= 0 ? value.installations as number : undefined;
	return {
		decision,
		steps,
		// Either the page sent more than the cap, or it sent steps we refused: both mean the
		// list in hand is not necessarily the whole procedure.
		truncated: rawSteps.length >= DEMONSTRATION_MAX_STEPS_V1 || steps.length < rawSteps.length,
		...(origin === undefined ? {} : { origin }),
		...(waitedMs === undefined ? {} : { waitedMs }),
		...(installations === undefined ? {} : { installations }),
	};
}