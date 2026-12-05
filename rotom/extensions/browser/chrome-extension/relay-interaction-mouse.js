// // Mouse-shaped dispatch: click, the hover/dblclick/right_click family and drag.
// // Each action returns the effect record the coordinator reports; none of them retries.
import { hitTestRequiredV1 } from "./hit-test.js";
import { dragSequenceV1, pointerSequenceV1 } from "./pointer-events.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { dragInterceptionByTabId } from "./relay-capture.js";
import { clearDispatchPointV1, coordinateHitTarget, dispatchPoint, hitTestRecordV1, interactionTargetObjectId, withBackgroundActivationGuard, withFocusEmulation } from "./relay-dispatch.js";
import { CLICK_TARGET_WAIT_MS, TARGET_STATE_WAIT_MS } from "./relay-limits.js";
import { delay } from "./relay-shared.js";

export async function dispatchClickActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation, force }) {

			const point = target.coordinate ? target.point : await dispatchPoint(target.debuggee, target.parsed.backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation);
			assertOperation();
			// A coordinate click is bound to the screenshot epoch and re-hit-tested below; a
			// ref-bound click must prove its own point is not covered by an overlay.
			const hitTest = target.coordinate || !hitTestRequiredV1(target.action, force)
				? (target.coordinate ? "coordinate" : "skipped")
				: hitTestRecordV1(await clearDispatchPointV1(target.debuggee, point, target.parsed.backendNodeId, assertOperation));
			assertOperation();
			const guarded = await withBackgroundActivationGuard(item, () => withFocusEmulation(target.debuggee, async () => {
				assertOperation();
				if (target.coordinate) {
					const currentHit = await coordinateHitTarget(target.debuggee, point, assertOperation);
					if (currentHit.backendNodeId !== target.hit.backendNodeId) throw new Error("coordinate click hit-test target changed before dispatch");
				}
				assertOperation();
				await assertOwned(item);
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mouseMoved", ...point, button: "none", pointerType: "mouse" });
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
			}, assertOperation), assertOperation);
			assertOperation();
			return { dispatch: "mouse", x: point.x, y: point.y, ...(target.coordinate ? { coordinate: true, observationEpoch: payload.observationEpoch, hitTested: true, hitNodeName: target.hit.nodeName } : {}), hitTest, focusEmulated: true, backgroundPreserved: guarded.restored, spawnedTabs: guarded.spawnedTabs };
		}

export async function dispatchPointerActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation, force }) {

			const point = await dispatchPoint(target.debuggee, target.parsed.backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation);
			assertOperation();
			const hitTest = hitTestRequiredV1(target.action, force) ? hitTestRecordV1(await clearDispatchPointV1(target.debuggee, point, target.parsed.backendNodeId, assertOperation)) : "skipped";
			assertOperation();
			const events = pointerSequenceV1(target.action, point);
			const guarded = await withBackgroundActivationGuard(item, () => withFocusEmulation(target.debuggee, async () => {
				assertOperation();
				await assertOwned(item);
				for (const event of events) await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", event);
			}, assertOperation), assertOperation);
			assertOperation();
			return { dispatch: "mouse", action: target.action, x: point.x, y: point.y, events: events.length, hitTest, focusEmulated: true, backgroundPreserved: guarded.restored, spawnedTabs: guarded.spawnedTabs };
		}

export async function dispatchDragActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation }) {

			const start = await dispatchPoint(target.debuggee, target.parsed.backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation);
			const end = await dispatchPoint(target.debuggee, target.dropParsed.backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation);
			assertOperation();
			const drag = dragSequenceV1(start, end);
			const slot = { data: undefined };
			let dragDataSource = "none";
			dragInterceptionByTabId.set(item.tabId, slot);
			let guarded;
			try {
				guarded = await withBackgroundActivationGuard(item, () => withFocusEmulation(target.debuggee, async () => {
					assertOperation();
					await assertOwned(item);
					// Interception must be on before the press, otherwise an HTML5 draggable
					// element starts a native drag the relay cannot complete.
					await chrome.debugger.sendCommand(target.debuggee, "Input.setInterceptDrags", { enabled: true });
					for (const event of drag.before) await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", event);
					for (const event of drag.moves) {
						assertOperation();
						await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", event);
						if (slot.data !== undefined) break;
					}
					// A pointer-based drag needs the moves only; an HTML5 drag answers with an
					// interception and then needs explicit drag events at the drop point.
					for (let attempt = 0; attempt < 12 && slot.data === undefined; attempt += 1) await delay(25);
					// Chrome does not start a real HTML5 drag from synthetic mouse input, so the
					// interception often never arrives. Fall back to DragData built from the
					// dragged element's own text; the page then reads it in `drop` via
					// dataTransfer. `dragstart` does not fire on this path, and the effect says so.
					let dragData = slot.data;
					if (dragData !== undefined) dragDataSource = "intercepted";
					if (dragData === undefined) {
						const objectId = await interactionTargetObjectId(target, assertOperation);
						if (objectId !== undefined) {
							// Only a draggable source takes drag events: a pointer-driven drag on a
							// plain element must stay a pure mouse sequence.
							const described = await valueWithinRelayDeadline(chrome.debugger.sendCommand(target.debuggee, "Runtime.callFunctionOn", {
								objectId,
								functionDeclaration: "function(){ return JSON.stringify({ draggable: this.draggable === true, text: (this.innerText || this.textContent || '').trim().slice(0, 1024) }); }",
								returnByValue: true,
							}), TARGET_STATE_WAIT_MS);
							const raw = described.value?.result?.value;
							let facts;
							try { facts = typeof raw === "string" ? JSON.parse(raw) : undefined; } catch { facts = undefined; }
							if (facts?.draggable === true) {
								dragData = { items: [{ mimeType: "text/plain", data: typeof facts.text === "string" ? facts.text : "" }], dragOperationsMask: 1 };
								dragDataSource = "synthesized-from-text";
							}
						}
					}
					if (dragData !== undefined) {
						for (const type of ["dragEnter", "dragOver", "drop"]) {
							assertOperation();
							await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchDragEvent", { type, ...end, data: dragData });
						}
					}
					for (const event of drag.after) await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", event);
					await chrome.debugger.sendCommand(target.debuggee, "Input.setInterceptDrags", { enabled: false });
				}, assertOperation), assertOperation);
			} finally {
				dragInterceptionByTabId.delete(item.tabId);
			}
			assertOperation();
			return { dispatch: "mouse", action: "drag", from: { x: start.x, y: start.y }, to: { x: end.x, y: end.y }, moves: drag.moves.length, droppedAt: payload.dropRef, html5: dragDataSource !== "none", dragDataSource, dragstartFired: dragDataSource === "intercepted", focusEmulated: true, backgroundPreserved: guarded.restored, spawnedTabs: guarded.spawnedTabs };
		}
