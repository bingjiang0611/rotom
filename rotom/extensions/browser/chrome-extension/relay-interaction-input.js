// // Keyboard, file, select and wheel dispatch. Each action returns the effect record the
// // coordinator reports, or undefined when the action has no effect of its own (type/select).
import { hitTestRequiredV1 } from "./hit-test.js";
import { keyEventV1, normalizeModifiersV1 } from "./key-table.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { HUMAN_WHEEL_STEP_DELAY_MS_V1, easedWheelDeltasV1, humanInputRequestedV1, typingPlanV1 } from "./human-input.js";
import { childSessionEntries } from "./relay-attach.js";
import { dispatchPoint, hitTestTargetWithinV1, withBackgroundActivationGuard, withFocusEmulation } from "./relay-dispatch.js";
import { interactionRef } from "./relay-interaction-target.js";
import { INTERACTION_SETTLE_POLL_MS, SCROLL_DISPATCH_WAIT_MS, SCROLL_EFFECT_WAIT_MS, SCROLL_SETTLE_MS, SCROLL_TARGET_WAIT_MS, TARGET_STATE_WAIT_MS } from "./relay-limits.js";
import { safeString } from "./relay-shared.js";

export async function dispatchUploadActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation }) {

			if (stateObjectId === undefined) throw new Error("interaction upload target could not be resolved");
			// The element must be a file input: setting files on anything else would either do
			// nothing or attach data to a control the caller did not mean.
			const isFileInput = await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
				objectId: stateObjectId,
				functionDeclaration: "function(){ return this.tagName === 'INPUT' && this.type === 'file'; }",
				returnByValue: true,
			}), TARGET_STATE_WAIT_MS);
			if (isFileInput.value?.result?.value !== true) throw new Error("interaction upload target is not a file input");
			assertOperation();
			await chrome.debugger.sendCommand(target.debuggee, "DOM.setFileInputFiles", { files: payload.paths, backendNodeId: target.parsed.backendNodeId });
			assertOperation();
			return { dispatch: "files", files: payload.paths.length, focusVerified: false };
		}

export async function dispatchKeypressActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation }) {

			if (stateObjectId === undefined) throw new Error("interaction keypress target could not be resolved");
			const key = payload.key;
			const modifiers = normalizeModifiersV1(payload.modifiers);
			if (modifiers === undefined) throw new Error("interaction keypress modifiers invalid");
			const keyEvent = keyEventV1(key, modifiers);
			if (!keyEvent) throw new Error("interaction keypress key invalid");
			const assertKeyTarget = () => {
				assertOperation();
				interactionRef(target.parsed.ref, item.documentGeneration);
				if (target.parsed.scopeId !== "r" && !childSessionEntries(item.tabId).some((entry) => entry.scopeId === target.parsed.scopeId && entry.sessionId === target.debuggee.sessionId)) throw new Error("interaction keypress frame is stale");
			};
			const guarded = await withBackgroundActivationGuard(item, () => withFocusEmulation(target.debuggee, async () => {
				assertKeyTarget();
				await chrome.debugger.sendCommand(target.debuggee, "DOM.focus", { backendNodeId: target.parsed.backendNodeId });
				await assertOwned(item);
				// Focus handlers can replace the input or redirect focus. Never send a key to
				// whichever control happens to be focused; prove the original object owns it.
				const focused = await chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
					objectId: stateObjectId,
					functionDeclaration: "function(){ return this.isConnected === true && !this.disabled && this.getRootNode().activeElement === this; }",
					returnByValue: true,
				});
				if (focused?.result?.value !== true) throw new Error("interaction keypress target did not retain focus");
				assertKeyTarget();
				// A real CDP key event, never insertText or a synthetic DOM KeyboardEvent. A key
				// that inserts a character travels as one keyDown carrying that character; a
				// chorded or non-printing key travels as rawKeyDown without text.
				const { text, unmodifiedText, ...parameters } = keyEvent;
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchKeyEvent", { ...parameters, ...(text === undefined ? {} : { text, unmodifiedText }), type: text === undefined ? (modifiers.length > 0 ? "keyDown" : "rawKeyDown") : "keyDown", ...(key === "a" && modifiers.some((modifier) => modifier === "Meta" || modifier === "Control") ? { commands: ["selectAll"] } : {}) });
				assertKeyTarget();
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchKeyEvent", { ...parameters, type: "keyUp" });
			}, assertOperation), assertOperation);
			assertOperation();
			return { dispatch: "keyboard", key, ...(modifiers.length > 0 ? { modifiers } : {}), focusVerified: true, focusEmulated: true, backgroundPreserved: guarded.restored, spawnedTabs: guarded.spawnedTabs };
		}

export async function dispatchTypeActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation, force }) {

			const text = safeString(payload.text, "text", 4096);
			// Typing goes to the focused control, so a covered or hidden field is the bug this
			// check exists for. A target with no measurable box keeps working as before, with
			// the result saying the check could not run.
			const hitTest = hitTestRequiredV1("type", force) ? await hitTestTargetWithinV1(target.debuggee, target.parsed.backendNodeId, assertOperation) : "skipped";
			assertOperation();
			await chrome.debugger.sendCommand(target.debuggee, "DOM.focus", { backendNodeId: target.parsed.backendNodeId });
			assertOperation();
			if (payload.replace === true) {
				const resolved = await chrome.debugger.sendCommand(target.debuggee, "DOM.resolveNode", { backendNodeId: target.parsed.backendNodeId });
				assertOperation();
				if (typeof resolved?.object?.objectId !== "string") throw new Error("interaction editable target could not be resolved");
				await chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
					objectId: resolved.object.objectId,
					functionDeclaration: "function(){ this.focus(); if (typeof this.select === 'function') this.select(); }",
					returnByValue: true,
				});
				assertOperation();
			}
			await assertOwned(item);
			assertOperation();
			// Opt-in human cadence: one insert per character with jittered delays. A text too long
			// for the budget falls back to a single insert instead of stalling the operation.
			const plan = humanInputRequestedV1(payload) ? typingPlanV1(text) : undefined;
			if (plan !== undefined && plan.withinBudget) {
				for (const [index, character] of plan.characters.entries()) {
					await chrome.debugger.sendCommand(target.debuggee, "Input.insertText", { text: character });
					assertOperation();
					if (index < plan.delays.length - 1) await new Promise((resolve) => setTimeout(resolve, plan.delays[index]));
				}
				return { hitTest, humanInput: { applied: true, characters: plan.characters.length, totalMs: plan.totalMs } };
			}
			await chrome.debugger.sendCommand(target.debuggee, "Input.insertText", { text });
			assertOperation();
			// Either not requested, or too long to type convincingly: say which.
			return { hitTest, ...(plan === undefined ? {} : { humanInput: { applied: false, reason: "budget", totalMs: plan.totalMs } }) };
}

export async function dispatchSelectActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation }) {

			const option = safeString(payload.option, "option", 512);
			const resolved = await chrome.debugger.sendCommand(target.debuggee, "DOM.resolveNode", { backendNodeId: target.parsed.backendNodeId });
			assertOperation();
			if (typeof resolved?.object?.objectId !== "string") throw new Error("interaction selectable target could not be resolved");
			await assertOwned(item);
			assertOperation();
			const selected = await chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
				objectId: resolved.object.objectId,
				arguments: [{ value: option }],
				functionDeclaration: "function(expected){ const options=Array.from(this.options||[]); const match=options.find((entry)=>entry.value===expected||entry.textContent?.trim()===expected); if(!match)return false; this.value=match.value; this.dispatchEvent(new Event('input',{bubbles:true})); this.dispatchEvent(new Event('change',{bubbles:true})); return true; }",
				returnByValue: true,
			});
			assertOperation();
			if (selected?.result?.value !== true) throw new Error("interaction select option not found");
		
			return undefined;
}

export async function dispatchScrollActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation }) {

			const direction = payload.direction === "up" ? "up" : payload.direction === "down" ? "down" : undefined;
			if (!direction) throw new Error("interaction scroll direction invalid");
			const amount = Number.isSafeInteger(payload.amount) && payload.amount >= 1 && payload.amount <= 100_000 ? payload.amount : 600;
			let scrollObjectId;
			if (Number.isSafeInteger(target.scrollBackendNodeId)) {
				const resolved = await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "DOM.resolveNode", { backendNodeId: target.scrollBackendNodeId }), SCROLL_EFFECT_WAIT_MS);
				if (resolved.ok && typeof resolved.value?.object?.objectId === "string") scrollObjectId = resolved.value.object.objectId;
			}
			const beforeMeasured = scrollObjectId === undefined ? { ok: false } : await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
				objectId: scrollObjectId,
				functionDeclaration: "function(){const target=this.nodeType===9?this.scrollingElement:this;return Number(target?.scrollTop)||0;}",
				returnByValue: true,
			}), SCROLL_EFFECT_WAIT_MS);
			const beforeResult = beforeMeasured.ok ? beforeMeasured.value : undefined;
			const point = await dispatchPoint(target.debuggee, target.parsed?.backendNodeId, SCROLL_TARGET_WAIT_MS, target.parsed !== undefined, target.parsed !== undefined, assertOperation);
			await assertOwned(item);
			assertOperation();
			const wheel = await withFocusEmulation(target.debuggee, async () => {
				assertOperation();
				let dispatchError;
				const total = direction === "down" ? amount : -amount;
				// Opt-in: eased wheel, several smaller deltas instead of one jump. The whole
				// sequence stays inside the same dispatch deadline as a single wheel event.
				const deltas = humanInputRequestedV1(payload) ? easedWheelDeltasV1(total) : [total];
				const dispatchPromise = (async () => {
					for (const delta of deltas) {
						await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mouseWheel", ...point, deltaX: 0, deltaY: delta, button: "none", pointerType: "mouse" }).catch((error) => { dispatchError = error; return undefined; });
						if (dispatchError) return;
						if (deltas.length > 1) await new Promise((resolve) => setTimeout(resolve, HUMAN_WHEEL_STEP_DELAY_MS_V1));
						assertOperation();
					}
				})();
				const dispatched = await valueWithinRelayDeadline(dispatchPromise, SCROLL_DISPATCH_WAIT_MS);
				if (dispatchError) throw dispatchError;
				if (!dispatched.ok) await dispatchPromise;
				let afterResult;
				if (dispatched.ok && scrollObjectId !== undefined) {
					const measureScrollTop = () => valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", { objectId: scrollObjectId, functionDeclaration: "function(){const target=this.nodeType===9?this.scrollingElement:this;return Number(target?.scrollTop)||0;}", returnByValue: true }), SCROLL_EFFECT_WAIT_MS);
					const expectedTop = Number(beforeResult?.result?.value);
					const settleDeadline = Date.now() + SCROLL_SETTLE_MS;
					let measured = await measureScrollTop();
					// Poll while the position is still where it started: a scroll that has
					// not moved yet gets the rest of the window, one that moved answers now.
					while (Number.isFinite(expectedTop) && measured.ok && Number(measured.value?.result?.value) === expectedTop && Date.now() < settleDeadline) {
						await new Promise((resolve) => setTimeout(resolve, INTERACTION_SETTLE_POLL_MS));
						assertOperation();
						measured = await measureScrollTop();
					}
					if (measured.ok) afterResult = measured.value;
				}
				return { dispatched, afterResult };
			}, assertOperation);
			assertOperation();
			const { dispatched, afterResult } = wheel;
			const before = Number(beforeResult?.result?.value);
			const after = Number(afterResult?.result?.value);
			return { dispatch: "mouseWheel", dispatchSettled: dispatched.ok, x: point.x, y: point.y, scrollBefore: Number.isFinite(before) ? before : null, scrollAfter: Number.isFinite(after) ? after : null, moved: Number.isFinite(before) && Number.isFinite(after) ? before !== after : null, scrollTargetRef: target.scrollTargetRef, scrollScope: target.scrollScope };
		}
