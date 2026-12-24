/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type RetryCallbacks, type RetryPolicy } from "@earendil-works/pi-ai";
import type { Model, Usage } from "@earendil-works/pi-ai/compat";
import {
	buildSessionProjection,
	type CompactionEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
} from "../session-manager.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	MAX_READ_FILES,
} from "./utils.ts";
import {
	buildContractAnchors,
	buildHandoffAdvisory,
	capCompactionSummary,
	compactionHistory,
	hasContractAnchors,
	MAX_COMPACTION_SUMMARY_CHARS,
	MIN_SUMMARY_BODY_CHARS,
} from "./summary-format.ts";
import {
	calculateContextTokens,
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	estimateProjectedContextTokens,
	getLastAssistantUsage,
	shouldCompact,
} from "./context-estimation.ts";
import {
	completeSummarization,
	type SummarizationCallMetrics,
	generateSummaryWithUsage,
	generateTurnPrefixSummary,
} from "./summarization.ts";
import { findProjectedCutPoint } from "./cut-point.ts";

export {
	buildContractAnchors,
	buildHandoffAdvisory,
	capCompactionSummary,
	compactionHistory,
	MAX_COMPACTION_SUMMARY_CHARS,
	MAX_COMPACTION_SUMMARY_TOKENS,
	MIN_SUMMARY_BODY_CHARS,
} from "./summary-format.ts";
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
export { completeSummarization, generateSummary, generateSummaryWithUsage, getSummarizationFailure } from "./summarization.ts";
export type { SummarizationCallMetrics } from "./summarization.ts";
export { findCutPoint, findTurnStartIndex } from "./cut-point.ts";
export type { CutPointResult } from "./cut-point.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/** Identify only the exact Pi-appended suffix backed by carried details.
 * Hook summaries and unmatched text remain intact because their lists may not be carried.
 */
function carriedFileListSuffix(entry: CompactionEntry): string | undefined {
	const details = entry.details as Partial<CompactionDetails> | undefined;
	if (entry.fromHook || !Array.isArray(details?.readFiles) || !Array.isArray(details.modifiedFiles)) {
		return undefined;
	}
	const carried = formatFileOperations(details.readFiles, details.modifiedFiles);
	return carried && entry.summary.endsWith(carried) ? carried : undefined;
}

/** Extract file operations from messages and previous compaction entries. */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				// Only the recent bounded tail is carried; modifiedFiles stay complete below.
				for (const f of details.readFiles.slice(-MAX_READ_FILES)) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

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
}

export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1].type === "compaction") {
		return undefined;
	}

	const projection = buildSessionProjection(pathEntries);
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let previousSummaryFileListSuffix: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		const previous = projectedEntries[prevCompactionIndex].sourceEntry as CompactionEntry;
		previousSummary = previous.summary;
		previousSummaryFileListSuffix = carriedFileListSuffix(previous);
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const tokensBefore = estimateProjectedContextTokens(projection, pathEntries).tokens;
	const cutPoint = findProjectedCutPoint(projectedEntries, boundaryStart, boundaryEnd, settings.keepRecentTokens);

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

	// Extract file operations from edited model-visible messages and the previous compaction.
	const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	const history = compactionHistory(pathEntries);

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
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
	// Preserve the full extension-visible checkpoint. Only the built-in summary omits
	// the carried suffix; check again because a before-compact hook may edit preparation.
	const carried = preparation.previousSummaryFileListSuffix;
	const unboundedPreviousSummary =
		carried && preparation.previousSummary?.endsWith(carried)
			? preparation.previousSummary.slice(0, -carried.length)
			: preparation.previousSummary;
	const previousSummary = unboundedPreviousSummary
		? capCompactionSummary(unboundedPreviousSummary, MAX_COMPACTION_SUMMARY_CHARS)
		: unboundedPreviousSummary;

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
		);
		summary = result.text;
		summaryUsage = result.usage;
		summaryCalls = [result.metrics];
	}

	// Compute file lists and append to summary
	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	const handoff = buildHandoffAdvisory(
		preparation.compactionCount ?? 0,
		preparation.compactionIntervals ?? [],
	);
	const fileSuffix = formatFileOperations(readFiles, modifiedFiles);
	let anchors: string | undefined;
	let boundedBody = summary;
	for (let attempt = 0; attempt < 4; attempt++) {
		const fixedChars =
			(anchors ? anchors.length + 2 : 0) +
			(handoff ? handoff.length + 2 : 0) +
			fileSuffix.length;
		const bodyBudget = Math.max(MIN_SUMMARY_BODY_CHARS, MAX_COMPACTION_SUMMARY_CHARS - fixedChars);
		const nextBody = capCompactionSummary(summary, bodyBudget);
		// Capping can trim a model-provided Contract Anchors section out of the kept head/tail; only
		// skip the fallback when the anchors survived in the bounded body.
		const nextAnchors = hasContractAnchors(nextBody)
			? undefined
			: buildContractAnchors(nextBody, previousSummary, modifiedFiles);
		if (nextBody === boundedBody && nextAnchors === anchors) break;
		boundedBody = nextBody;
		anchors = nextAnchors;
	}
	summary = [
		boundedBody,
		...(anchors ? [anchors] : []),
		...(handoff ? [handoff] : []),
	].join("\n\n");
	// Keep the file-list suffix final so carriedFileListSuffix can match it on the next compaction.
	summary += fileSuffix;

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		summaryCalls,
		details: { readFiles, modifiedFiles } as CompactionDetails,
	};
}
