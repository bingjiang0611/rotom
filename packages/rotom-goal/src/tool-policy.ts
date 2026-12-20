import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const GOAL_COMPLETE_TOOL = "goal_complete";
export const GOAL_BLOCKED_TOOL = "goal_blocked";
export const GOAL_WAIT_TOOL = "goal_wait";
export const GOAL_CONTINUE_TOOL = "goal_continue";
export const GOAL_TOOL_NAMES = [GOAL_COMPLETE_TOOL, GOAL_BLOCKED_TOOL, GOAL_WAIT_TOOL, GOAL_CONTINUE_TOOL] as const;
const GOAL_TOOL_NAME_SET = new Set<string>(GOAL_TOOL_NAMES);
const REQUIRED_GOAL_TOOL_NAMES = [GOAL_COMPLETE_TOOL, GOAL_BLOCKED_TOOL, GOAL_CONTINUE_TOOL] as const;

export type GoalToolPolicyApi = Pick<ExtensionAPI, "getActiveTools"> &
	Partial<Pick<ExtensionAPI, "getAllTools" | "setActiveTools">>;

export function isGoalToolName(name: string): boolean {
	return GOAL_TOOL_NAME_SET.has(name);
}

// Updating a presentation-only checklist is not work on the objective.
export function countsAsGoalWork(name: string): boolean {
	return name !== "update_steps" && !isGoalToolName(name);
}

export function goalToolsAvailable(pi: Pick<ExtensionAPI, "getActiveTools">) {
	const active = new Set(pi.getActiveTools());
	return REQUIRED_GOAL_TOOL_NAMES.every((name) => active.has(name));
}

export function canActivateGoalTools(pi: GoalToolPolicyApi) {
	if (goalToolsAvailable(pi)) return true;
	if (typeof pi.setActiveTools !== "function") return false;
	const active = new Set(pi.getActiveTools());
	const registered =
		typeof pi.getAllTools === "function"
			? new Set(pi.getAllTools().map((tool) => tool.name))
			: GOAL_TOOL_NAME_SET;
	return REQUIRED_GOAL_TOOL_NAMES.every((name) => active.has(name) || registered.has(name));
}

export function activateGoalTools(pi: GoalToolPolicyApi): boolean {
	if (typeof pi.setActiveTools !== "function") return goalToolsAvailable(pi);
	const active = pi.getActiveTools();
	const activeSet = new Set(active);
	const registered =
		typeof pi.getAllTools === "function"
			? new Set(pi.getAllTools().map((tool) => tool.name))
			: GOAL_TOOL_NAME_SET;
	const toActivate = GOAL_TOOL_NAMES.filter((name) => registered.has(name) && !activeSet.has(name));
	const candidateActive = new Set([...active, ...toActivate]);
	if (!REQUIRED_GOAL_TOOL_NAMES.every((name) => candidateActive.has(name))) {
		return false;
	}
	if (toActivate.length > 0) {
		pi.setActiveTools([...active, ...toActivate]);
	}
	return goalToolsAvailable(pi);
}

export function deactivateGoalTools(
	pi: GoalToolPolicyApi,
	pinnedTools: ReadonlySet<string> = new Set(),
): void {
	if (typeof pi.setActiveTools !== "function") return;
	const active = pi.getActiveTools();
	const next = active.filter((name) => !GOAL_TOOL_NAME_SET.has(name) || pinnedTools.has(name));
	if (next.length !== active.length) {
		pi.setActiveTools(next);
	}
}

export function assertGoalToolsAvailable(pi: Pick<ExtensionAPI, "getActiveTools">) {
	if (goalToolsAvailable(pi)) return;
	throw new Error(
		"goal_complete, goal_blocked or goal_continue are unavailable; include them in the active tool allowlist or leave the restrictive tool mode first.",
	);
}
