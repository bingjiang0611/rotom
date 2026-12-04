/**
 * Parsing and bounds for `wait_for` conditions and `act_ui.expect`.
 *
 * These rules decide whether a condition is even askable, before any outline, CDP
 * snapshot or helper is consulted: exactly one of ref/scopeRef, at least one of
 * text/role/value, a value only with an exact ref, and a bounded timeout. Kept out of
 * `src/bridge.ts` so the rules can be exercised without a live look or a backend.
 */
import type { ActParams, WaitForParams } from "../contract.ts";
import { toFiniteNumber } from "../platform/coerce.ts";

/** Timeout bounds for one wait; the floor keeps a single poll from being a spin. */
export const MIN_WAIT_TIMEOUT_MS = 100;
export const MAX_WAIT_TIMEOUT_MS = 60_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;

export interface NormalizedWaitCondition {
	text?: string;
	role?: string;
	value?: string;
	scopeRef?: string;
	scopeExact: boolean;
	gone: boolean;
	timeoutMs: number;
}

export type RawWaitCondition = WaitForParams | NonNullable<ActParams["expect"]>;

function trimmed(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	return text.length > 0 ? text : undefined;
}

/** Coerce the timeout into the accepted window; NaN, Infinity and negatives fall back. */
export function normalizeWaitTimeoutMs(value: unknown): number {
	return Math.max(MIN_WAIT_TIMEOUT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.trunc(toFiniteNumber(value, DEFAULT_WAIT_TIMEOUT_MS))));
}

/** The one scope a condition may name; ref and scopeRef are mutually exclusive. */
export function conditionScopeRef(params: RawWaitCondition): string | undefined {
	const ref = trimmed(params.ref);
	const scopeRef = trimmed(params.scopeRef);
	if (ref && scopeRef) throw new Error("A UI condition accepts ref or scopeRef, not both.");
	return ref ?? scopeRef;
}

export function validateCondition(params: RawWaitCondition): NormalizedWaitCondition {
	const text = trimmed(params.text);
	const role = trimmed(params.role);
	const value = trimmed(params.value);
	const scopeRef = conditionScopeRef(params);
	if (!text && !role && !value) throw new Error("A UI condition requires text, role, or value.");
	if (role && !text && !value && !scopeRef) throw new Error("A role-only UI condition requires ref or scopeRef.");
	if (value && !params.ref) throw new Error("A value UI condition requires an exact ref.");
	return { text, role, value, scopeRef, scopeExact: Boolean(params.ref), gone: params.until === "absent", timeoutMs: normalizeWaitTimeoutMs(params.timeoutMs) };
}