// // Mouse-shaped dispatch: click, the hover/dblclick/right_click family and drag.
// // Each action returns the effect record the coordinator reports; none of them retries.
import { hitTestRequiredV1 } from "./hit-test.js";
import { clearDispatchPointV1, hitTestPointV1, hitTestRecordV1 } from "./relay-capture.js";
import { dragSequenceV1, pointerSequenceV1 } from "./pointer-events.js";
import { HUMAN_MOVE_DELAY_MS_V1, humanInputRequestedV1, humanLandingPointV1, humanPathV1, pressHoldMsV1 } from "./human-input.js";
import { valueWithinRelayDeadline } from "./relay-deadline.js";
import { dragInterceptionByTabId } from "./relay-capture.js";
import { coordinateHitTarget, dispatchPoint, interactionTargetObjectId, withBackgroundActivationGuard, withFocusEmulation } from "./relay-dispatch.js";
import { CLICK_TARGET_WAIT_MS, TARGET_STATE_WAIT_MS } from "./relay-limits.js";
import { delay } from "./relay-shared.js";

export async function dispatchClickActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation, force }) {

			let point = target.coordinate ? target.point : await dispatchPoint(target.debuggee, target.parsed.backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation);
			assertOperation();
			// A coordinate click is bound to the screenshot epoch and re-hit-tested below; a
			// ref-bound click must prove its own point is not covered by an overlay.
			let hitTest;
			if (target.coordinate || !hitTestRequiredV1(target.action, force)) hitTest = target.coordinate ? "coordinate" : "skipped";
			else {
				const cleared = await clearDispatchPointV1(target.debuggee, point, target.parsed.backendNodeId, assertOperation);
				if (cleared?.point) point = cleared.point;
				hitTest = hitTestRecordV1(cleared);
			}
			assertOperation();
			// Opt-in human input. A coordinate click keeps its exact point: the caller bound it to
			// a screenshot epoch, so the motion is added but the landing is not moved.
			const humanInput = humanInputRequestedV1(payload);
			let landing = point;
			if (humanInput && target.coordinate !== true) {
				const nudged = humanLandingPointV1(point);
				const verified = nudged.x === point.x && nudged.y === point.y ? { relation: "self", occluded: false }
					: await hitTestPointV1(target.debuggee, nudged, target.parsed.backendNodeId, assertOperation).catch(() => undefined);
				const relation = hitTestRecordV1(verified);
				landing = relation === "self" || relation === "descendant" || relation === "ancestor" ? nudged : point;
			}
			const waypoints = humanInput ? humanPathV1({ x: Math.max(0, landing.x - 120), y: Math.max(0, landing.y - 80) }, landing) : undefined;
			const holdMs = humanInput ? pressHoldMsV1() : 0;
			const guarded = await withBackgroundActivationGuard(item, () => withFocusEmulation(target.debuggee, async () => {
				assertOperation();
				if (target.coordinate) {
					const currentHit = await coordinateHitTarget(target.debuggee, point, assertOperation);
					if (currentHit.backendNodeId !== target.hit.backendNodeId) throw new Error("coordinate click hit-test target changed before dispatch");
				}
				assertOperation();
				await assertOwned(item);
				for (const waypoint of waypoints ?? []) {
					await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mouseMoved", ...waypoint, button: "none", pointerType: "mouse" });
					await delay(HUMAN_MOVE_DELAY_MS_V1);
					assertOperation();
				}
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mouseMoved", ...landing, button: "none", pointerType: "mouse" });
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mousePressed", ...landing, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
				if (humanInput) await delay(holdMs);
				await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", { type: "mouseReleased", ...landing, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
			}, assertOperation), assertOperation);
			assertOperation();
			return { dispatch: "mouse", x: landing.x, y: landing.y, ...(target.coordinate ? { coordinate: true, observationEpoch: payload.observationEpoch, hitTested: true, hitNodeName: target.hit.nodeName } : {}), hitTest, focusEmulated: true, backgroundPreserved: guarded.restored, spawnedTabs: guarded.spawnedTabs,
				...(humanInput ? { humanInput: { applied: true, waypoints: waypoints === undefined ? 0 : waypoints.length, pressHoldMs: holdMs } } : {}) };
		}

export async function dispatchPointerActionV1({ target, item, payload, stateObjectId, chrome, assertOwned, assertOperation, force }) {

			let point = await dispatchPoint(target.debuggee, target.parsed.backendNodeId, CLICK_TARGET_WAIT_MS, true, true, assertOperation);
			assertOperation();
			let hitTest = "skipped";
			if (hitTestRequiredV1(target.action, force)) {
				const cleared = await clearDispatchPointV1(target.debuggee, point, target.parsed.backendNodeId, assertOperation);
				if (cleared?.point) point = cleared.point;
				hitTest = hitTestRecordV1(cleared);
			}
			assertOperation();
			// Opt-in human input: a curved approach and a real press dwell. The landing point is
			// re-hit-tested at its own coordinates, because a nudge that lands on a neighbour is
			// a click on the wrong element, not a nicer click.
			const humanInput = humanInputRequestedV1(payload);
			let landing = point;
			let waypoints;
			let holdMs = 0;
			if (humanInput) {
				const nudged = humanLandingPointV1(point);
				// Only a nudge that provably still hits the same element is used: self, a
				// descendant or an ancestor of it. Anything else (a neighbour, an overlay, an
				// unreadable hit test) keeps the exact point the caller authorized.
				const verified = nudged.x === point.x && nudged.y === point.y ? { relation: "self", occluded: false }
					: await hitTestPointV1(target.debuggee, nudged, target.parsed.backendNodeId, assertOperation).catch(() => undefined);
				const relation = hitTestRecordV1(verified);
				landing = relation === "self" || relation === "descendant" || relation === "ancestor" ? nudged : point;
				// The browser's real pointer position is not observable from the relay, so the
				// approach starts a bounded distance away instead of pretending to know it.
				waypoints = humanPathV1({ x: Math.max(0, landing.x - 120), y: Math.max(0, landing.y - 80) }, landing);
				holdMs = pressHoldMsV1();
			}
			const events = pointerSequenceV1(target.action, landing, waypoints);
			const guarded = await withBackgroundActivationGuard(item, () => withFocusEmulation(target.debuggee, async () => {
				assertOperation();
				await assertOwned(item);
				for (const event of events) {
					await chrome.debugger.sendCommand(target.debuggee, "Input.dispatchMouseEvent", event);
					// Dwell where a person would dwell: after the press, and briefly between moves.
					if (humanInput && event.type === "mouseReleased") await delay(holdMs);
					else if (humanInput && event.type === "mouseMoved") await delay(HUMAN_MOVE_DELAY_MS_V1);
					assertOperation();
				}
			}, assertOperation), assertOperation);
			assertOperation();
			return { dispatch: "mouse", action: target.action, x: landing.x, y: landing.y, events: events.length, hitTest, focusEmulated: true, backgroundPreserved: guarded.restored, spawnedTabs: guarded.spawnedTabs,
				...(humanInput ? { humanInput: { applied: true, waypoints: waypoints === undefined ? 0 : waypoints.length, pressHoldMs: holdMs } } : {}) };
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
