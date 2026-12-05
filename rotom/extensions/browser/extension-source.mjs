// Whole-extension source for tests that assert "the extension enforces X somewhere".
// The worker is a thin entry, so reading only service-worker.js would miss every rule
// that now lives in a relay module; this joins the entry with those modules in a stable
// order. Assertions that care about *where* a rule lives read that module directly.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const MODULE_PATTERN = /^(?:service-worker|relay-[\w-]+)\.js$/u;

export async function extensionSourceV1(dir) {
	const names = (await readdir(dir)).filter((name) => MODULE_PATTERN.test(name)).sort();
	const parts = await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
	return parts.join("\n");
}

/** Body of one operation handler in the split modules, addressed by its exported name. */
export function operationHandlerV1(source, handler) {
	const match = source.match(new RegExp(`export async function ${handler}\\([\\s\\S]*?\\n\\}`, "u"));
	return match?.[0] ?? "";
}
