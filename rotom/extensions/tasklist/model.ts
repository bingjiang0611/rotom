export const TASKLIST_TOOL = "update_steps";
export const MAX_STEPS = 12;
export const MAX_TITLE_LENGTH = 140;

export function tasklistEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !["0", "false", "no"].includes(env.ROTOM_TASKLIST?.trim().toLowerCase() ?? "");
}

export const statuses = ["pending", "in_progress", "done", "skipped", "failed"] as const;
export type Step = { title: string; status: typeof statuses[number] };
export type StepUpdate = { index: number; title?: string; status?: Step["status"] };
const titleRegex = /^(?=\s*\S)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;

function readStatus(value: unknown): Step["status"] | undefined {
	return typeof value === "string" && statuses.includes(value as Step["status"]) ? value as Step["status"] : undefined;
}

function readTitle(value: unknown): string | undefined {
	if (typeof value !== "string" || !titleRegex.test(value) || [...value].length > MAX_TITLE_LENGTH) return undefined;
	return value.trim();
}

function readStep(value: unknown): Step | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { title, status } = value as { title?: unknown; status?: unknown };
	const safeTitle = readTitle(title);
	const safeStatus = readStatus(status);
	return safeTitle !== undefined && safeStatus !== undefined ? { title: safeTitle, status: safeStatus } : undefined;
}

export function parseSteps(value: unknown): Step[] | undefined {
	if (!Array.isArray(value) || value.length > MAX_STEPS) return undefined;
	const result: Step[] = [];
	for (const entry of value) {
		const step = readStep(entry);
		if (!step) return undefined;
		result.push(step);
	}
	return result;
}

export function readSteps(details: unknown): Step[] | undefined {
	if (!details || typeof details !== "object" || !("steps" in details)) return;
	return parseSteps((details as { steps: unknown }).steps);
}

export function parseUpdates(value: unknown): StepUpdate[] | undefined {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_STEPS) return undefined;
	const result: StepUpdate[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") return undefined;
		const { index, title, status } = entry as { index?: unknown; title?: unknown; status?: unknown };
		if (typeof index !== "number" || !Number.isInteger(index) || index < 1 || index > MAX_STEPS) return undefined;
		const hasTitle = title !== undefined;
		const hasStatus = status !== undefined;
		if (!hasTitle && !hasStatus) return undefined;
		const update: StepUpdate = { index };
		if (hasTitle) {
			const safeTitle = readTitle(title);
			if (safeTitle === undefined) return undefined;
			update.title = safeTitle;
		}
		if (hasStatus) {
			const safeStatus = readStatus(status);
			if (safeStatus === undefined) return undefined;
			update.status = safeStatus;
		}
		result.push(update);
	}
	return result;
}

export function applyUpdates(steps: readonly Step[], updates: readonly StepUpdate[]): Step[] | undefined {
	const next = steps.map(step => ({ ...step }));
	for (const update of updates) {
		const target = next[update.index - 1];
		if (!target) return undefined;
		if (update.title !== undefined) target.title = update.title;
		if (update.status !== undefined) target.status = update.status;
	}
	return next;
}

export function isOpen(step: Step): boolean {
	return step.status === "pending" || step.status === "in_progress";
}
