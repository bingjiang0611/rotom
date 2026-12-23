// `demonstrate`: record what a person does in the tab, then hand it back as steps.
//
// The recording reuses the human intervention card as its start/stop control: the model asks
// for a demonstration, the person performs it and presses Continue (or Cancel to discard).
// Steps are captured by a recorder in the isolated world of each frame, so no page global, no
// `scripting` permission and no `Runtime.enable` subscription is involved.
//
// One real limitation is stated where it matters: a navigation destroys the document that
// holds the recorder's buffer, so steps recorded before a navigation are gone. The navigation
// itself is still reported as a step, and recording continues on the new document.
import { demonstrationWaitMsV1, dumpDemonstrationRecorderExpressionV1, installDemonstrationRecorderExpressionV1, mergeDemonstrationStepsV1 } from "./demonstrate.js";
import { humanReasonV1, installHumanCardExpressionV1, removeHumanCardExpressionV1 } from "./human-card.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { CARD_CLEANUP_WAIT_MS_V1, CARD_COMMAND_WAIT_MS_V1, createCardWorldV1, raceCardOutcomesV1, waitForCardWorldV1 } from "./relay-human.js";
import { beginTabOperation, itemOriginV1 } from "./relay-state.js";

/** Recording installations are capped like the card: a login flow can cross several documents. */
const MAX_RECORDING_INSTALLATIONS = 8;
const ORIGIN_PATTERN = /^https?:/u;
const DEFAULT_REASON = "请在该标签页完成一次演示操作，完成后点 Continue。不要输入真实密码或一次性验证码。";

export async function demonstrateOperationV1({ item, payload, assertOperation }) {
	if (typeof globalThis.chrome === "undefined") throw new Error("chrome API unavailable");
	const chrome = globalThis.chrome;
	assertOperation();
	if (!ORIGIN_PATTERN.test(item.url ?? "")) throw new Error("demonstrate 只适用于 http(s) 网页标签；内部页无法录制");
	const origin = itemOriginV1(item.url);
	const release = beginTabOperation(item.tabId);
	try { return await demonstrateInnerV1({ item, payload, assertOperation, chrome, origin }); }
	finally { release(); }
}

async function demonstrateInnerV1({ item, payload, assertOperation, chrome, origin }) {
	const reason = humanReasonV1(payload.reason ?? DEFAULT_REASON);
	const waitMs = demonstrationWaitMsV1(payload.waitMs);
	const startedAt = Date.now();
	const deadlineAt = startedAt + waitMs;
	const debuggee = { tabId: item.tabId };
	const send = async (method, params) => {
		const reply = await valueWithinRelayDeadline(chrome.debugger.sendCommand(debuggee, method, params), CARD_COMMAND_WAIT_MS_V1);
		if (!reply.ok) throw new Error(`demonstration command ${method} unavailable`);
		return reply.value;
	};
	const steps = [];
	let decision = "unavailable";
	let installations = 0;
	let navigatedBefore = false;
	for (let attempt = 0; attempt < MAX_RECORDING_INSTALLATIONS && Date.now() < deadlineAt; attempt += 1) {
		const world = navigatedBefore
			? await waitForCardWorldV1(send, deadlineAt - Date.now())
			: await createCardWorldV1(send).catch(() => undefined);
		if (world === undefined) {
			if (navigatedBefore) continue;
			break;
		}
		installations += 1;
		if (navigatedBefore) steps.push({ action: "navigate", ...(world.url === undefined ? {} : { url: world.url }) });
		// Record first, then ask: the person may act before the card finishes painting.
		await evaluateInWorld(chrome, item.tabId, world.contextId, installDemonstrationRecorderExpressionV1(), CARD_COMMAND_WAIT_MS_V1);
		const remaining = Math.max(1_000, deadlineAt - Date.now());
		const settled = await raceCardOutcomesV1({
			chrome,
			tabId: item.tabId,
			contextId: world.contextId,
			expression: installHumanCardExpressionV1({ reason, origin, waitMs: remaining, acceptLabel: "完成", cancelLabel: "取消" }),
			remaining,
		});
		await evaluateInWorld(chrome, item.tabId, world.contextId, removeHumanCardExpressionV1(), CARD_CLEANUP_WAIT_MS_V1);
		if (settled.kind === "decision") {
			decision = settled.value?.decision === "continue" ? "continue" : settled.value?.decision === "cancel" ? "cancel" : "cancelled";
			const dumped = await evaluateInWorld(chrome, item.tabId, world.contextId, dumpDemonstrationRecorderExpressionV1(), CARD_COMMAND_WAIT_MS_V1);
			pushSteps(steps, dumped?.result?.value?.steps);
			break;
		}
		if (settled.kind === "timeout") { decision = "timeout"; break; }
		if (settled.kind === "lost" && Date.now() >= deadlineAt - 250) { decision = "timeout"; break; }
		if (settled.kind !== "navigation") { decision = "cancelled"; break; }
		navigatedBefore = true;
	}
	// Only a finished demonstration produces steps; cancel or an unreachable card means the
	// person did not agree to hand these actions over.
	const merged = decision === "continue" ? mergeDemonstrationStepsV1(steps) : [];
	return {
		schemaVersion: 1,
		kind: "rotom-browser-demonstration",
		decision,
		origin,
		steps: merged,
		installations,
		waitedMs: Math.max(0, Date.now() - startedAt),
	};
}

/** One evaluate in an existing world; a failure is reported as no value, never as an error. */
async function evaluateInWorld(chrome, tabId, contextId, expression, budgetMs) {
	const reply = await valueWithinRelayDeadline(chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
		expression,
		contextId,
		returnByValue: true,
		awaitPromise: false,
		userGesture: false,
	}), budgetMs);
	return reply.ok ? reply.value : undefined;
}

/** Page-supplied steps are appended in order and clipped; nothing here trusts their shape. */
function pushSteps(target, rawSteps) {
	if (!Array.isArray(rawSteps)) return;
	for (const step of rawSteps) {
		if (step === null || typeof step !== "object") continue;
		target.push(step);
	}
}