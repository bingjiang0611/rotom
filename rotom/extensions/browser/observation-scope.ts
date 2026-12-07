// Narrowed, incremental and contextual observations: parameter validation and result
// sanitisation for the three optional `snapshot_visible` extras.
//
// The rule this module exists to protect: a narrowed or widened view must never claim
// completeness. `contentComplete` stays false whenever `scope` narrowed the page, and a delta
// whose baseline is from another document is reported as `fresh` instead of a mass removal.
import { record, safeString } from "./tool-results.ts";
import { safeModelTextV1 } from "./browser-relay.ts";

export const OBSERVATION_SCOPE_PARAMS_V1 = ["auto", "full"] as const;
export const OBSERVATION_CONTEXT_MAX_V1 = 10;
export const OBSERVATION_DIFF_MAX_ITEMS_V1 = 50;
export const OBSERVATION_OUTER_REGIONS_V1 = ["nav", "header", "footer", "aside", "search", "form"] as const;
export const BROWSER_OBSERVATION_SCOPE_CAPABILITY_V1 = "observation-scope-diff" as const;

export interface ObservationScopeV1 {
	requested: "auto" | "full";
	applied: "main" | "none";
	omittedRegions?: string[];
	reason?: string;
}

export interface ObservationContextV1 {
	requested: number;
	emitted: number;
	truncated?: boolean;
}

export interface ObservationDiffNodeV1 {
	ref: string;
	role: string;
	name: string;
	context?: true;
}

export interface ObservationDiffV1 {
	baseline: "previous" | "fresh";
	added: ObservationDiffNodeV1[];
	removed: ObservationDiffNodeV1[];
	changed: ObservationDiffNodeV1[];
	truncated: boolean;
}

export interface SnapshotExtrasV1 {
	scope?: "auto" | "full";
	diff?: boolean;
	context?: number;
}

/**
 * Validate the three extras against the read they belong to. All of them are refused outside
 * `snapshot_visible` because `snapshot`/`read_full` have their own completeness contract.
 */
export function snapshotExtrasV1(params: Record<string, unknown>, filtered: boolean, operation: string): SnapshotExtrasV1 {
	const { scope, diff, context } = params;
	if (scope === undefined && diff === undefined && context === undefined) return {};
	if (operation !== "snapshot_visible")
		throw new Error("scope/diff/context 仅允许 snapshot_visible；snapshot 与 read_full 的完整覆盖语义不能被这些参数改变");
	if (scope !== undefined && !OBSERVATION_SCOPE_PARAMS_V1.some((value) => value === scope))
		throw new Error("snapshot_visible scope 必须是 auto 或 full");
	if (diff !== undefined && typeof diff !== "boolean")
		throw new Error("snapshot_visible diff 必须是布尔值");
	if (context !== undefined) {
		if (!Number.isSafeInteger(context) || (context as number) < 1 || (context as number) > OBSERVATION_CONTEXT_MAX_V1)
			throw new Error(`snapshot_visible context 必须是 1–${OBSERVATION_CONTEXT_MAX_V1} 的整数`);
		if (!filtered)
			throw new Error("snapshot_visible context 需要同时给出 text 或 role；没有命中就没有上下文");
	}
	return {
		...(scope === undefined ? {} : { scope: scope as SnapshotExtrasV1["scope"] }),
		...(diff === undefined ? {} : { diff }),
		...(context === undefined ? {} : { context: context as number }),
	};
}

export function sanitizeObservationScopeV1(value: unknown): ObservationScopeV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value)) throw new Error("browser observation scope 无效");
	const requested = value.requested === "auto" || value.requested === "full" ? value.requested : undefined;
	const applied = value.applied === "main" || value.applied === "none" ? value.applied : undefined;
	if (requested === undefined || applied === undefined) throw new Error("browser observation scope 无效");
	const omittedRegions = Array.isArray(value.omittedRegions)
		? value.omittedRegions.slice(0, OBSERVATION_OUTER_REGIONS_V1.length).filter((region) => OBSERVATION_OUTER_REGIONS_V1.some((known) => known === region)) as string[]
		: undefined;
	const reason = value.reason === undefined ? undefined : safeString(value.reason, "scope.reason", 64);
	// A narrowed view that still claims completeness contradicts itself.
	if (applied === "main" && omittedRegions === undefined) throw new Error("browser observation scope 缺少 omittedRegions；请重载 Chrome 扩展");
	return { requested, applied, ...(omittedRegions === undefined || omittedRegions.length === 0 ? {} : { omittedRegions }), ...(reason === undefined ? {} : { reason }) };
}

export function sanitizeObservationContextV1(value: unknown): ObservationContextV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value)) throw new Error("browser observation context 无效");
	if (!Number.isSafeInteger(value.requested) || (value.requested as number) < 1 || (value.requested as number) > OBSERVATION_CONTEXT_MAX_V1)
		throw new Error("browser observation context.requested 无效");
	if (!Number.isSafeInteger(value.emitted) || (value.emitted as number) < 0 || (value.emitted as number) > OBSERVATION_CONTEXT_MAX_V1 * 2)
		throw new Error("browser observation context.emitted 无效");
	return { requested: value.requested as number, emitted: value.emitted as number, ...(value.truncated === true ? { truncated: true } : {}) };
}

function sanitizeDiffNodesV1(value: unknown, label: string): ObservationDiffNodeV1[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > OBSERVATION_DIFF_MAX_ITEMS_V1) throw new Error(`browser observation diff.${label} 无效`);
	return value.map((node, index) => {
		if (!record(node)) throw new Error(`browser observation diff.${label}[${index}] 无效`);
		return { ref: safeString(node.ref, `diff.${label}[${index}].ref`, 128), role: safeModelTextV1(node.role, 128), name: safeModelTextV1(node.name, 1_024) };
	});
}

export function sanitizeObservationDiffV1(value: unknown): ObservationDiffV1 | undefined {
	if (value === undefined) return undefined;
	if (!record(value)) throw new Error("browser observation diff 无效");
	const baseline = value.baseline === "previous" || value.baseline === "fresh" ? value.baseline : undefined;
	if (baseline === undefined) throw new Error("browser observation diff.baseline 无效");
	// A fresh baseline has nothing to compare against; deltas alongside it would be invented.
	if (baseline === "fresh" && (Array.isArray(value.added) && value.added.length > 0 || Array.isArray(value.removed) && value.removed.length > 0 || Array.isArray(value.changed) && value.changed.length > 0))
		throw new Error("browser observation diff 在 fresh 基线上不能有增量");
	return {
		baseline,
		added: sanitizeDiffNodesV1(value.added, "added"),
		removed: sanitizeDiffNodesV1(value.removed, "removed"),
		changed: sanitizeDiffNodesV1(value.changed, "changed"),
		truncated: value.truncated === true,
	};
}
/** `snapshot_visible` query: a bounded text substring and an exact role, plus the read filter. */
export function observationQueryV1(params: Record<string, unknown>): { text?: string; role?: string; filtered: boolean } {
	const text = params.text === undefined ? undefined : safeString(params.text, "text", 256);
	const role = params.role === undefined ? undefined : safeString(params.role, "role", 128);
	return { ...(text === undefined ? {} : { text }), ...(role === undefined ? {} : { role }), filtered: text !== undefined || role !== undefined };
}
