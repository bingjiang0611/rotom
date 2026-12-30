/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { RetryCallbacks, RetryPolicy } from "@earendil-works/pi-ai";
import type { Model, Usage } from "@earendil-works/pi-ai/compat";
import {
	buildSessionProjection,
	type CompactionEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
	type SessionProjection,
} from "../session-manager.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	type CompactionSettings,
	checkpointBudget,
	estimateProjectedContextTokens,
	summaryTokenBudget,
} from "./context-estimation.ts";
import { findProjectedCutPoint } from "./cut-point.ts";
import { buildFileEvidence, carriedFileListSuffix, checkpointFileOps, type FileEvidence } from "./file-evidence.ts";
import {
	type HandoffDetails,
	type HandoffPlan,
	handoffInput,
	prepareHandoff,
	projectHandoff,
	resolveHandoff,
} from "./handoff.ts";
import { generateSummaryWithUsage, generateTurnPrefixSummary, type SummarizationCallMetrics } from "./summarization.ts";
import {
	buildHandoffAdvisory,
	capCompactionSummary,
	compactionHistory,
	finalizeCompactionSummary,
	MAX_COMPACTION_SUMMARY_TOKENS,
} from "./summary-format.ts";
import type { FileOperations } from "./utils.ts";

export type { CompactionSettings, ContextUsageEstimate } from "./context-estimation.ts";
export {
	calculateContextTokens,
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	getLastAssistantUsage,
	shouldCompact,
} from "./context-estimation.ts";
export type { CutPointResult } from "./cut-point.ts";
export { findCutPoint, findTurnStartIndex } from "./cut-point.ts";
export type { SummarizationCallMetrics } from "./summarization.ts";
export {
	completeSummarization,
	generateSummary,
	generateSummaryWithUsage,
	getSummarizationFailure,
} from "./summarization.ts";
export {
	buildContractAnchors,
	buildHandoffAdvisory,
	capCompactionSummary,
	compactionHistory,
	MAX_COMPACTION_SUMMARY_CHARS,
	MAX_COMPACTION_SUMMARY_TOKENS,
	MIN_SUMMARY_BODY_CHARS,
} from "./summary-format.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	fileEvidence?: FileEvidence;
	handoff?: HandoffDetails;
}

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessagesFromProjectedEntryForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages are prompt state, not conversation; the compaction entry carries their replay.
	return entry.messages.filter((message) => message.role !== "system");
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** Timing of each built-in summary request; absent for extension-provided compactions. */
	summaryCalls?: SummarizationCallMetrics[];
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
}

// ============================================================================
// Types
// ============================================================================

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Room beside the retained request view at preparation time. Rechecked before commit. */
	summaryTokensAvailable?: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** Exact Pi-appended suffix backed by fileOps; omitted only by built-in summarization. */
	previousSummaryFileListSuffix?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
	/** Number of compactions including this one, when known from the session branch. */
	compactionCount?: number;
	/** User-turn intervals between consecutive compactions, including the current one. */
	compactionIntervals?: number[];
	usageEntryId?: string | null;
	handoff?: HandoffPlan;
	canRecall?: boolean;
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	options: {
		model?: Pick<Model<string>, "provider" | "id"> & Partial<Pick<Model<string>, "contextWindow">>;
		canRecall?: boolean;
		project?: (canonical: SessionProjection) => SessionProjection;
	} = {},
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	const projection = projectHandoff(buildSessionProjection(pathEntries), pathEntries, options.canRecall === true);
	// Size and choose the cut by the request view, summarize the canonical, edited messages at the same positions.
	const display = options.project?.(projection) ?? projection;
	const projectedEntries = projection.entries;
	let previous: CompactionEntry | undefined;
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let previousSummaryFileListSuffix: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		const entry = projectedEntries[prevCompactionIndex];
		previous = entry.sourceEntry as CompactionEntry;
		const checkpoint = entry.messages.find((m) => m.role === "compactionSummary");
		previousSummary = checkpoint?.summary;
		const suffix = carriedFileListSuffix(previous);
		if (suffix && previousSummary?.endsWith(suffix)) previousSummaryFileListSuffix = suffix;
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const { tokens: tokensBefore, lastUsageIndex } = estimateProjectedContextTokens(display, pathEntries, options.model);
	const usageEntryId =
		lastUsageIndex === null
			? null
			: (display.entries.findLast((entry) => entry.messages.includes(display.messages[lastUsageIndex]))?.sourceEntry
					.id ?? null);
	const available = options.model?.contextWindow
		? checkpointBudget(display.messages, options.model.contextWindow, settings)
		: Infinity;
	const tailBudget = available - MAX_COMPACTION_SUMMARY_TOKENS - 1;
	const keep = settings.keepRecentTokens;
	const cutPoint = findProjectedCutPoint(
		display.entries,
		boundaryStart,
		boundaryEnd,
		keep > 0 && keep >= available ? Math.max(1, tailBudget) : keep,
		tailBudget,
	);

	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return undefined;
	const firstKeptEntryId = firstKeptEntry.id;
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(getMessagesFromProjectedEntryForCompaction);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(getMessagesFromProjectedEntryForCompaction)
		: [];

	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	const summarized = projectedEntries.slice(boundaryStart, cutPoint.firstKeptEntryIndex);
	const fileOps = checkpointFileOps(pathEntries, summarized, previous);
	const handoff = prepareHandoff(pathEntries, summarized, previous);
	const history = compactionHistory(pathEntries);

	return {
		firstKeptEntryId,
		usageEntryId,
		handoff,
		canRecall: options.canRecall,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		summaryTokensAvailable: options.model?.contextWindow
			? summaryTokenBudget(display, cutPoint.firstKeptEntryIndex, available)
			: undefined,
		previousSummary,
		previousSummaryFileListSuffix,
		fileOps,
		settings,
		compactionCount: history.count,
		compactionIntervals: history.intervals,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 * @param sessionId - Optional routing session ID forwarded without enabling prompt caching
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<CompactionResult> {
	const { firstKeptEntryId, messagesToSummarize, turnPrefixMessages, isSplitTurn, tokensBefore, fileOps } =
		preparation;
	if (preparation.summaryTokensAvailable !== undefined && preparation.summaryTokensAvailable <= 0) {
		throw new Error("Compaction summary exceeds budget beside the retained messages");
	}
	// Preserve the full extension-visible checkpoint. Only the built-in summary omits
	// the carried suffix; check again because a before-compact hook may edit preparation.
	const carried = preparation.previousSummaryFileListSuffix;
	const unboundedPreviousSummary =
		carried && preparation.previousSummary?.endsWith(carried)
			? preparation.previousSummary.slice(0, -carried.length)
			: preparation.previousSummary;
	const input = handoffInput(unboundedPreviousSummary, preparation.handoff);
	const previousSummary = input ? capCompactionSummary(input) : input;

	// Generate summaries and merge into one
	let summary: string;
	let summaryUsage: Usage;
	let summaryCalls: SummarizationCallMetrics[];

	if (isSplitTurn && turnPrefixMessages.length > 0) {
		// The turn-prefix summary does not read the history summary, so both requests run at
		// once. A failed request aborts its sibling, so a compaction that already failed stops
		// spending tokens; the first failure is the error the caller sees.
		const sibling = new AbortController();
		const callSignal = signal ? AbortSignal.any([signal, sibling.signal]) : sibling.signal;
		const abortSiblingOnFailure = <T>(call: Promise<T>): Promise<T> =>
			call.catch((error: unknown) => {
				sibling.abort();
				throw error;
			});
		const [historyResult, turnPrefixResult] = await Promise.all([
			messagesToSummarize.length > 0
				? abortSiblingOnFailure(
						generateSummaryWithUsage(
							messagesToSummarize,
							model,
							undefined,
							apiKey,
							headers,
							callSignal,
							customInstructions,
							previousSummary,
							thinkingLevel,
							streamFn,
							env,
							retry,
							callbacks,
							sessionId,
							preparation.handoff,
						),
					)
				: undefined,
			abortSiblingOnFailure(
				generateTurnPrefixSummary(
					turnPrefixMessages,
					model,
					apiKey,
					headers,
					env,
					callSignal,
					thinkingLevel,
					streamFn,
					retry,
					callbacks,
					sessionId,
					customInstructions,
					preparation.handoff,
				),
			),
		]);
		const historyText = historyResult?.text ?? previousSummary ?? "No prior history.";
		// Merge into single summary
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixResult.text}`;
		summaryUsage = historyResult ? combineUsage(historyResult.usage, turnPrefixResult.usage) : turnPrefixResult.usage;
		summaryCalls = historyResult ? [historyResult.metrics, turnPrefixResult.metrics] : [turnPrefixResult.metrics];
	} else {
		// Just generate history summary
		const result = await generateSummaryWithUsage(
			messagesToSummarize,
			model,
			undefined,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
			preparation.handoff,
		);
		summary = result.text;
		summaryUsage = result.usage;
		summaryCalls = [result.metrics];
	}

	const files = buildFileEvidence(fileOps);
	const evidence = resolveHandoff(summary, preparation.handoff, preparation.canRecall, [
		...messagesToSummarize,
		...turnPrefixMessages,
	]);
	summary = finalizeCompactionSummary(
		{
			summary: evidence.summary,
			modifiedFiles: files.confirmedFiles,
			fileSuffix: files.fileSuffix,
			handoff: buildHandoffAdvisory(preparation.compactionCount ?? 0, preparation.compactionIntervals ?? []),
			quotes: evidence.quotes,
			omitted: evidence.omitted,
		},
		preparation.summaryTokensAvailable,
	);
	const details: CompactionDetails = summary.endsWith(files.fileSuffix)
		? files.details
		: buildFileEvidence(fileOps, 0).details;
	if (evidence.handoff) details.handoff = evidence.handoff;

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		summaryCalls,
		details,
	};
}
