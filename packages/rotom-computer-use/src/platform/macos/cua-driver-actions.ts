// Mapping platform act requests onto real cua-driver tools.
import { CuaDriverToolError, type CuaDriverClient, type CuaDriverRequestOptions } from "./cua-driver-client.ts";
import { toFiniteNumber } from "../coerce.ts";
import {
	normalizeActResult,
	normalizeDeliveryMode,
	mapKey,
	staleRefResult,
	toolErrorResult,
	unsupportedActResult,
	type LookMeta,
} from "./cua-driver-protocol.ts";
import type { HelperActResult, PlatformActRequest, PlatformTarget } from "../types.ts";

export interface ActionPerformerDeps {
	client: CuaDriverClient;
	resolveLook: (lookId: string) => LookMeta | undefined;
	resolveWireRef: (lookId: string, ref: string) => string | undefined;
	runTool: (tool: string, args: Record<string, unknown>, options?: CuaDriverRequestOptions) => Promise<HelperActResult>;
}

export function createActPerformer(deps: ActionPerformerDeps): (request: PlatformActRequest, options?: CuaDriverRequestOptions) => Promise<HelperActResult> {
	const { runTool } = deps;
	return async (request, options) => {
		const params = request.params as Record<string, unknown>;
		const target = request.target;
		const deliveryMode = normalizeDeliveryMode(request);
		const meta = deps.resolveLook(request.lookId);
		const pid = request.pid ?? meta?.pid;
		const windowId = meta?.windowId;
		const windowScope = {
			...(pid !== undefined ? { pid } : {}),
			...(windowId !== undefined ? { window_id: windowId } : {}),
		};
		let wireRef: string | undefined;
		if ("ref" in target) {
			wireRef = deps.resolveWireRef(request.lookId, target.ref);
			if (!wireRef) return staleRefResult(target.ref, request.lookId);
		}
		const coordinates = "x" in target ? target as { x: number; y: number } : undefined;
		const coordinateScope = () => {
			if (!coordinates || pid === undefined || windowId === undefined) return undefined;
			return { pid, window_id: windowId, x: coordinates.x, y: coordinates.y };
		};
		const refScope = (): Record<string, unknown> | undefined => wireRef ? { element_token: wireRef, ...(pid !== undefined ? { pid } : {}) } : undefined;

		switch (request.action) {
			case "press":
			case "click": {
				const button = typeof params.button === "string" ? params.button : "left";
				const clickCount = Math.trunc(toFiniteNumber(params.clickCount, 1));
				const tool = button === "right" ? "right_click" : clickCount >= 2 ? "double_click" : "click";
				if (wireRef) return await runTool(tool, { element_token: wireRef, delivery_mode: deliveryMode, ...(pid !== undefined ? { pid } : {}) }, options);
				const scope = coordinateScope();
				if (!scope) return { outcome: "didnt", error: { code: "invalid_target", message: `${request.action} by coordinates needs a pid, window_id and observed screenshot coordinates.` } };
				return await runTool(tool, { ...scope, ...(button === "middle" ? { button: "middle" } : {}), delivery_mode: deliveryMode }, options);
			}
			case "typeText": {
				const text = String(params.text ?? "");
				if (wireRef) return await runTool("type_text", { element_token: wireRef, text, literal: true, delivery_mode: deliveryMode, ...(pid !== undefined ? { pid } : {}) }, options);
				return await runTool("type_text", { ...windowScope, text, literal: true, delivery_mode: deliveryMode }, options);
			}
			case "setText": {
				const text = String(params.text ?? "");
				if (wireRef) return await runTool("set_value", { element_token: wireRef, value: text, ...(pid !== undefined ? { pid } : {}) }, options);
				return await runTool("type_text", { ...windowScope, text, literal: true, delivery_mode: deliveryMode }, options);
			}
			case "keypress": {
				const keys = Array.isArray(params.keys) ? params.keys.map((key) => String(key)) : [];
				if (keys.length === 0) return { outcome: "didnt", error: { code: "invalid_request", message: "keypress needs at least one key." } };
				const scope = wireRef ? refScope() : windowScope;
				if (keys.length === 1) {
					return await runTool("press_key", { ...scope, key: mapKey(keys[0]), delivery_mode: deliveryMode }, options);
				}
				return await runTool("hotkey", { ...scope, keys: keys.map(mapKey), delivery_mode: deliveryMode }, options);
			}
			case "scroll": {
				const scrollX = toFiniteNumber(params.scrollX, 0);
				const scrollY = toFiniteNumber(params.scrollY, 0);
				const direction = Math.abs(scrollY) >= Math.abs(scrollX)
					? (scrollY < 0 ? "up" : "down")
					: (scrollX < 0 ? "left" : "right");
				const magnitude = Math.max(Math.abs(scrollX), Math.abs(scrollY));
				const amount = Math.max(1, Math.min(50, Math.round(magnitude > 0 ? magnitude / 10 : 3) || 3));
				const scope = wireRef ? refScope() : coordinateScope() ?? windowScope;
				return await runTool("scroll", { ...scope, direction, amount, delivery_mode: deliveryMode }, options);
			}
			case "drag": {
				const pathPoints = Array.isArray(params.path) ? (params.path as Array<{ x?: number; y?: number }>) : [];
				const from = pathPoints[0];
				const to = pathPoints[pathPoints.length - 1];
				if (!from || !to || pid === undefined || windowId === undefined) {
					return { outcome: "didnt", error: { code: "invalid_target", message: "drag needs pid, window_id and a path with at least one point." } };
				}
				return await runTool("drag", {
					pid,
					window_id: windowId,
					from_x: toFiniteNumber(from.x, 0),
					from_y: toFiniteNumber(from.y, 0),
					to_x: toFiniteNumber(to.x, 0),
					to_y: toFiniteNumber(to.y, 0),
					delivery_mode: deliveryMode,
				}, options);
			}
			case "clear": {
				if (wireRef) return await runTool("set_value", { element_token: wireRef, value: "", ...(pid !== undefined ? { pid } : {}) }, options);
				const first = await runTool("hotkey", { ...windowScope, keys: ["cmd", "a"], delivery_mode: deliveryMode }, options);
				if (first.outcome === "didnt") return first;
				return await runTool("press_key", { ...windowScope, key: "delete", delivery_mode: deliveryMode }, options);
			}
			case "select": {
				if (!wireRef) return { outcome: "didnt", error: { code: "invalid_target", message: "select needs an element ref." } };
				return await runTool("set_value", { element_token: wireRef, value: String(params.option ?? ""), ...(pid !== undefined ? { pid } : {}) }, options);
			}
			case "setChecked": {
				if (!wireRef) return { outcome: "didnt", error: { code: "invalid_target", message: "setChecked needs an element ref." } };
				return await runTool("set_value", { element_token: wireRef, value: params.checked === true ? "1" : "0", ...(pid !== undefined ? { pid } : {}) }, options);
			}
			case "setValue": {
				if (!wireRef) return { outcome: "didnt", error: { code: "invalid_target", message: "setValue needs an element ref." } };
				return await runTool("set_value", { element_token: wireRef, value: String(params.value ?? ""), ...(pid !== undefined ? { pid } : {}) }, options);
			}
			case "open": {
				if (!wireRef) return { outcome: "didnt", error: { code: "invalid_target", message: "open needs an element ref." } };
				return await runTool("click", { element_token: wireRef, action: "open", delivery_mode: deliveryMode, ...(pid !== undefined ? { pid } : {}) }, options);
			}
			case "showMenu": {
				if (!wireRef) return { outcome: "didnt", error: { code: "invalid_target", message: "showMenu needs an element ref." } };
				return await runTool("click", { element_token: wireRef, action: "show_menu", delivery_mode: deliveryMode, ...(pid !== undefined ? { pid } : {}) }, options);
			}
			case "expand":
			case "collapse": {
				if (!wireRef) return { outcome: "didnt", error: { code: "invalid_target", message: `${request.action} needs an element ref.` } };
				return await runTool("click", { element_token: wireRef, action: "show_alternate_ui", delivery_mode: deliveryMode, ...(pid !== undefined ? { pid } : {}) }, options);
			}
			case "focus": {
				if (wireRef) return await runTool("click", { element_token: wireRef, delivery_mode: deliveryMode, ...(pid !== undefined ? { pid } : {}) }, options);
				if (pid !== undefined) return await runTool("bring_to_front", { pid, ...(windowId !== undefined ? { window_id: windowId } : {}) }, options);
				return unsupportedActResult("focus");
			}
			case "hover":
			case "moveMouse": {
				const point = coordinates ?? ("focus" in target ? (target as { focus: { x: number; y: number } }).focus : undefined);
				if (!point) return { outcome: "didnt", error: { code: "invalid_target", message: `${request.action} needs coordinates.` } };
				return await runTool("move_cursor", { x: point.x, y: point.y }, options);
			}
			case "scrollTo":
				return unsupportedActResult("scrollTo");
			default:
				return unsupportedActResult(String((request as { action?: unknown }).action ?? "unknown"));
		}
	};
}

export function createToolRunner(deps: { client: CuaDriverClient }): (
	tool: string,
	args: Record<string, unknown>,
	options?: CuaDriverRequestOptions,
) => Promise<HelperActResult> {
	return async (tool, args, options) => {
		try {
			const result = await deps.client.callTool(tool, args, options);
			return normalizeActResult(tool, result);
		} catch (error) {
			if (error instanceof CuaDriverToolError) return toolErrorResult(error);
			throw error;
		}
	};
}

export type { PlatformTarget };
