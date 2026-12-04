/**
 * The guard strings a product's bash tool really returns for a shell browser launch, read from that
 * product's own browser extension source. Nothing here is a hand-written policy mock. The constants
 * moved from extensions/browser/index.ts into browser-shell-guard.ts, so both files are read.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What the compared prompt says when a product's guard does not reject local device automation. */
export const NO_BLOCK_PROJECTION = "(this product's bash guard does not classify local device automation as a browser task, so the command is not rejected)";

const GUARD_SOURCES = ["extensions/browser/index.ts", "extensions/browser/browser-shell-guard.ts"];

export function guardReasons(productAgentDir: string): { browserLaunch: string; localDeviceAutomation: string } {
	const source = GUARD_SOURCES.map((path) => join(productAgentDir, path)).filter((path) => existsSync(path)).map((path) => readFileSync(path, "utf8")).join("\n");
	const constant = (name: string): string | undefined => new RegExp(`const ${name} = "([^"]+)"`, "u").exec(source)?.[1];
	const legacy = constant("BACKGROUND_BROWSER_ROUTE_REASON");
	if (legacy) return { browserLaunch: legacy, localDeviceAutomation: legacy };
	const browserLaunch = constant("BROWSER_FOREGROUND_LAUNCH_REASON");
	if (!browserLaunch) throw new Error(`no browser-route guard reason found in ${productAgentDir}`);
	return { browserLaunch, localDeviceAutomation: NO_BLOCK_PROJECTION };
}
