// // Tiny shared helpers: shape guards, bounded strings, error flattening and delays.
// // No relay state lives here, so every other module may import it.
import { RELAY_SETTLE_MS } from "./relay-deadline.js";
import { MAX_NAME_CHARS } from "./relay-limits.js";

export function record(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
export function safeString(value, name, max = 256) {
	if (typeof value !== "string" || value.length < 1 || value.length > max || value.includes("\0")) throw new Error(`${name} invalid`);
	return value;
}
export function safeName(value) {
	const name = safeString(value, "tabName", 64);
	if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/.test(name)) throw new Error("tabName format invalid");
	return name;
}
export function boundedText(value, max = MAX_NAME_CHARS) {
	return typeof value === "string" ? value.slice(0, max).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "") : "";
}
export function publicError(error) {
	if (error instanceof Error) {
		if (/tab|url|session|timeout|debugger|navigation|relay|screenshot|snapshot|operation|owned|interaction|target|ref|download|agent|deploy|quota|console|network|lease|navigation|pattern|level|cursor|allowedOrigins|resourceType|failedOnly|devtools|expression|world|viewport|frame|invalid/iu.test(error.message)) return error.message.slice(0, 512);
	}
	return "browser relay operation failed";
}

export function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
export async function settleWithin(promise, timeoutMs = RELAY_SETTLE_MS) {
	await Promise.race([Promise.resolve(promise).catch(() => undefined), delay(timeoutMs)]);
}

export function axValue(node, field) {
	const value = node?.[field]?.value;
	return typeof value === "string" ? boundedText(value) : "";
}
export function axStates(node) {
	const result = [];
	for (const property of Array.isArray(node.properties) ? node.properties : []) {
		if (!["checked","disabled","expanded","focused","invalid","pressed","readonly","required","selected"].includes(property?.name)) continue;
		const value = property?.value?.value;
		if (typeof value === "boolean" || typeof value === "string" || typeof value === "number") result.push(`${property.name}=${String(value).slice(0, 32)}`);
	}
	return result;
}
