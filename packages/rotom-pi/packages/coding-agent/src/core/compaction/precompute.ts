import { AsyncLocalStorage } from "node:async_hooks";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type Model, type Usage } from "@earendil-works/pi-ai";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import type { Extension } from "../extensions/types.ts";
import { createCompactionSummaryMessage } from "../messages.ts";
import type { SessionEntry, SessionManager, SessionProjection } from "../session-manager.ts";
import { type CompactionPreparation, type CompactionResult, prepareCompaction } from "./compaction.ts";
import { type CompactionSettings, estimateTokens } from "./context-estimation.ts";
import { isHistoryCurrent } from "./history-boundary.ts";

const background = new AsyncLocalStorage<boolean>();

type Disposition =
	| "selected"
	| "error"
	| "timeout"
	| "oversized"
	| "stale"
	| "model"
	| "thinking"
	| "branch"
	| "overflow"
	| "offload"
	| "extension"
	| "cancelled"
	| "disabled"
	| "reload"
	| "manual"
	| "abort";

type Observation =
	| { phase: "start"; tokensBefore: number; model: string; provider: string }
	| { phase: "request" | "take" | "ready" }
	| { phase: "usage"; totalTokens: number }
	| { phase: "end"; reason: Disposition };

type Observer = (update: Observation) => void;

/** A synchronous, read-only admission check. A before-compact interceptor may own
 * summarization or forbid it altogether. Never send history ahead of such a hook
 * unless the extension explicitly supports it. The normal hook still runs at commit. */
export interface CompactionPrecomputeEvent {
	type: "session_compaction_precompute";
	sessionManager: Pick<SessionManager, "getBranch">;
	/** Test the current async request, even if a foreground request is in flight too. */
	isBackgroundRequest: () => boolean;
	/** Per-candidate metadata only. No updates if another extension vetoes admission. */
	observe?: (observer: Observer) => void;
}

declare module "../extensions/types.ts" {
	interface SessionCompactEvent {
		/** Estimate of the committed projection, not the next provider's input usage. */
		estimatedTokensAfter?: number;
	}

	interface ExtensionAPI {
		on(event: "session_compaction_precompute", handler: (event: CompactionPrecomputeEvent) => boolean): () => void;
	}
}

function admitted(extensions: Extension[], branch: SessionEntry[], observers: Observer[]): boolean {
	const event: CompactionPrecomputeEvent = {
		type: "session_compaction_precompute",
		sessionManager: { getBranch: () => branch },
		isBackgroundRequest: () => background.getStore() === true,
		observe: (observer) => observers.push(observer),
	};
	for (const extension of extensions) {
		if (!extension.handlers.get("session_before_compact")?.length) continue;
		const checks = extension.handlers.get(event.type);
		if (!checks?.length) return false;
		for (const check of checks) {
			const allowed: unknown = check(event);
			if (allowed instanceof Promise) void allowed.catch(() => {});
			if (allowed !== true) return false;
		}
	}
	return true;
}

interface Context {
	manager: SessionManager;
	model: Model<any>;
	settings: CompactionSettings;
	thinking: string;
	stream: StreamFn;
	extensions: Extension[];
	canRecall?: boolean;
	project?: (projection: SessionProjection, branch: SessionEntry[]) => SessionProjection;
}

interface Origin {
	context: Context;
	sessionId: string;
	length: number;
	anchor: string;
}

interface Candidate extends Origin {
	controller: AbortController;
	result: Promise<CompactionResult | undefined>;
	report: Observer;
}

/** Cap the head start on large windows, and leave most of a small window intact. */
function inBand(tokens: number, { model, settings }: Context): boolean {
	const limit = model.contextWindow - settings.reserveTokens;
	return tokens > limit - Math.min(32768, Math.floor(limit / 5)) && tokens <= limit;
}

export function compactionOrigin(context: Context, branch: SessionEntry[]): Origin {
	return {
		context,
		sessionId: context.manager.getSessionId(),
		length: branch.length,
		anchor: branch[branch.length - 1].id,
	};
}

export function isCurrentCompaction(origin: Origin, current: Context): boolean {
	const { context, length, anchor, sessionId } = origin;
	const branch = current.manager.getBranch();
	if (
		current.manager.getSessionId() !== sessionId ||
		current.model !== context.model ||
		current.stream !== context.stream ||
		current.thinking !== context.thinking ||
		current.canRecall !== context.canRecall ||
		current.settings.enabled !== context.settings.enabled ||
		current.settings.reserveTokens !== context.settings.reserveTokens ||
		current.settings.keepRecentTokens !== context.settings.keepRecentTokens ||
		branch[length - 1]?.id !== anchor
	)
		return false;
	return isHistoryCurrent(branch, length - 1);
}

/** Estimate the actual retained tail, including everything appended during the request. */
export function checkpointFits(result: CompactionResult, { manager, settings, model, project }: Context): boolean {
	const raw = manager.buildSessionProjection();
	const projection = project ? project(raw, manager.getBranch()) : raw;
	const cut = projection.entries.findIndex((entry) => entry.sourceEntry.id === result.firstKeptEntryId);
	if (cut < 0) return false;
	const system = getCurrentSystemMessage(projection.messages);
	let tokens = system ? estimateTokens(system) : 0;
	tokens += estimateTokens(
		createCompactionSummaryMessage(result.summary, result.tokensBefore, new Date().toISOString()),
	);
	for (let i = cut; i < projection.entries.length; i++) {
		for (const message of projection.entries[i].messages) {
			if (message.role !== "system") tokens += estimateTokens(message);
		}
	}
	return tokens < model.contextWindow - settings.reserveTokens;
}

/** One speculative checkpoint per session. Only the foreground may apply it. */
export class PrecomputedCompaction {
	private candidate?: Candidate;

	clear(reason: Disposition): void {
		const pending = this.candidate;
		this.candidate = undefined;
		pending?.controller.abort();
		pending?.report({ phase: "end", reason });
	}

	start(
		context: Context,
		usageTokens: number,
		summarize: (plan: CompactionPreparation, signal: AbortSignal, stream: StreamFn) => Promise<CompactionResult>,
		record: (usage: Usage) => void,
	): void {
		if (this.candidate || !context.settings.enabled || (usageTokens > 0 && !inBand(usageTokens, context))) return;
		const { manager, settings, stream } = context;
		const branch = manager.getBranch();
		const plan = prepareCompaction(branch, settings, {
			model: context.model,
			canRecall: context.canRecall,
			project: (raw) => context.project?.(raw, branch) ?? raw,
		});
		const observers: Observer[] = [];
		if (!plan || !inBand(plan.tokensBefore, context) || !admitted(context.extensions, branch, observers)) return;

		const report: Observer = (update) => {
			for (const observer of observers) {
				try {
					const result: unknown = observer({ ...update });
					if (result instanceof Promise) void result.catch(() => {});
				} catch {
					// Instrumentation cannot veto work or interrupt accounting.
				}
			}
			if (update.phase === "end") observers.length = 0;
		};

		const origin = compactionOrigin(context, branch);
		const { length, anchor, sessionId } = origin;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
		// Record every reported request once, including a discarded checkpoint or
		// a completed half of a split turn. Do not add the cost again at adoption.
		const metered: StreamFn = async (model, transcript, options) => {
			signal.throwIfAborted();
			report({ phase: "request" });
			const response = await stream(model, transcript, options);
			void response
				.result()
				.then(({ usage }) => {
					report({ phase: "usage", totalTokens: usage.totalTokens });
					if (manager.getSessionId() === sessionId && manager.getBranch()[length - 1]?.id === anchor) {
						record(usage);
					}
				})
				.catch(() => {});
			return response;
		};
		// A failed attempt occupies its slot until the normal threshold. Retrying
		// on every tool call can otherwise multiply a long session's cost.
		report({
			phase: "start",
			tokensBefore: plan.tokensBefore,
			model: context.model.id,
			provider: context.model.provider,
		});
		const request = background.run(true, () => summarize(plan, signal, metered));
		const result = raceWithAbortSignal(request, signal).then(
			(value) => {
				report({ phase: "ready" });
				return value;
			},
			() => {
				report({ phase: "end", reason: signal.aborted ? "timeout" : "error" });
				return undefined;
			},
		);
		this.candidate = { ...origin, controller, result, report };
	}

	async take(current: Context, tokensBefore: number): Promise<CompactionResult | undefined> {
		const pending = this.candidate;
		if (!pending || !isCurrentCompaction(pending, current)) return undefined;
		pending.report({ phase: "take" });
		const result = await pending.result;
		if (!result || pending.controller.signal.aborted || !isCurrentCompaction(pending, current)) return undefined;
		if (!checkpointFits(result, current)) {
			pending.report({ phase: "end", reason: "oversized" });
			return undefined;
		}
		const details = typeof result.details === "object" ? result.details : undefined;
		return { ...result, tokensBefore, details: { ...details, precomputed: true } };
	}
}
