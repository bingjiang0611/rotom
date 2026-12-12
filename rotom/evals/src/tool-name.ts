/** A planned tool name, matched by the segment that names the tool.

A plan may spell the same tool as `browser_interact`, `functions.browser_interact` (provider
namespace) or `browser_inspect.screenshot` (tool plus its operation). Judges compare the tool
segment, so neither spelling is a different plan. */
export function namesTool(value: unknown, tool: string): boolean {
	if (typeof value !== "string") return false;
	return value.trim().toLowerCase().split(/[.\s]+/u).includes(tool);
}
/** A planned tool that re-reads interface state instead of acting on it.

The case gives no tool list, so the plan may name the observation step in its own words
(`observe_ui`, `browser_inspect`, `get_ui_state`, `snapshot_visible`). An action tool is never
a re-observation, however it is spelled. */
export function reobserves(value: unknown): boolean {
	const name = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (!name) return false;
	if (/(?:^|[.\s])(?:act|click|press|type|scroll|drag|execute|dispatch|tap)/u.test(name)) return false;
	return /observ|inspect|snapshot|state|outline|refresh/u.test(name);
}
