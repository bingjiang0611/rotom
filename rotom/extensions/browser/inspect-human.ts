// `request_human`: raise the card in the tab and turn the answer into a bounded result.
//
// Kept out of `inspect-execute.ts` because it is the one inspect operation that waits for a
// person instead of reading or moving the page, and because its capability gate must run
// before the relay is asked to do anything.
import { BROWSER_HUMAN_INTERVENTION_CAPABILITY_V1, BROWSER_HUMAN_MAX_WAIT_MS_V1 } from "./browser-relay.ts";
import { dialogBlockingV1 } from "./browser-relay-sanitize.ts";
import { sanitizeHumanInterventionV1 } from "./browser-relay-sanitize-action.ts";
import { relayClientTimeoutMs } from "./chrome-extension/relay-deadline.js";
import { safeInteger } from "./tool-results.ts";

/** The client surface this operation needs; nothing else from the runtime. */
export interface BrowserHumanRequestContextV1 {
	relayClient: {
		requireCapability(capability: string, message: string): void;
		request(operation: string, payload: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
	};
	tabName: string | undefined;
	params: Record<string, unknown>;
	signal?: AbortSignal;
	boundedResult(value: unknown): unknown;
	clearTextBaselines(): void;
}

export async function requestHumanV1({ relayClient, tabName, params, signal, boundedResult, clearTextBaselines }: BrowserHumanRequestContextV1): Promise<unknown> {
	// The card is the only way a person can answer, so the relay must be able to draw one:
	// an older relay would sit on the request until the timeout with nothing on screen.
	relayClient.requireCapability(BROWSER_HUMAN_INTERVENTION_CAPABILITY_V1, "browser relay 不支持人工介入卡片；请在 chrome://extensions 重载 Rotom Browser Relay");
	if (params.reason !== undefined && (typeof params.reason !== "string" || params.reason.length === 0 || params.reason.length > 280))
		throw new Error("reason 必须是不超过 280 字符的字符串");
	const humanWait = params.timeoutMs === undefined ? undefined : safeInteger(params.timeoutMs, "timeoutMs", 1_000, BROWSER_HUMAN_MAX_WAIT_MS_V1);
	const answered = await relayClient.request("request_human", {
		tabName,
		...(params.reason === undefined ? {} : { reason: params.reason }),
		...(humanWait === undefined ? {} : { timeoutMs: humanWait }),
	}, { signal, timeoutMs: relayClientTimeoutMs("request_human", { timeoutMs: humanWait }) });
	// A suspended tab answers with the dialog refusal instead of a decision.
	const blocked = dialogBlockingV1(answered);
	if (blocked !== undefined)
		return boundedResult(blocked);
	const decision = sanitizeHumanInterventionV1(answered);
	if (decision === undefined)
		throw new Error("browser relay 返回的人工介入结果无效");
	// Whatever the person did may have changed the page; the next read must be fresh.
	clearTextBaselines();
	return boundedResult({ kind: "browser-human-intervention", tabName, ...decision });
}