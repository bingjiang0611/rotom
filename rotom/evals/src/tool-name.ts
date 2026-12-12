/** A planned tool name, matched by the segment that names the tool.

A plan may spell the same tool as `browser_interact`, `functions.browser_interact` (provider
namespace) or `browser_inspect.screenshot` (tool plus its operation). Judges compare the tool
segment, so neither spelling is a different plan. */
export function namesTool(value: unknown, tool: string): boolean {
	if (typeof value !== "string") return false;
	return value.trim().toLowerCase().split(/[.\s]+/u).includes(tool);
}