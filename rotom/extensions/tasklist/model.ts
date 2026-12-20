export const TASKLIST_TOOL = "update_steps";

export function tasklistEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !["0", "false", "no"].includes(env.ROTOM_TASKLIST?.trim().toLowerCase() ?? "");
}

export const statuses = ["pending", "in_progress", "done", "skipped", "failed"] as const;
export type Step = { title: string; status: typeof statuses[number] };
export const titlePattern = String.raw`^(?=\s*\S)[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$`;
const titleRegex = new RegExp(titlePattern, "u");

export function readSteps(details: unknown): Step[] | undefined {
	if (!details || typeof details !== "object" || !("steps" in details)) return;
	const { steps } = details;
	if (!Array.isArray(steps) || steps.length > 12) return;
	const result: Step[] = [];
	for (const step of steps) {
		if (!step || typeof step !== "object" || typeof step.title !== "string"
			|| !titleRegex.test(step.title) || [...step.title].length > 64 || !statuses.includes(step.status)) return;
		result.push({ title: step.title.trim(), status: step.status });
	}
	return result;
}

export function isOpen(step: Step): boolean {
	return step.status === "pending" || step.status === "in_progress";
}
