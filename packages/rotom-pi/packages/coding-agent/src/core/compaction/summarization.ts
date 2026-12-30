import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	contentText,
	normalizeContext,
	type RetryCallbacks,
	type RetryPolicy,
	retryAssistantCall,
	uuidv7,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	Model,
	SimpleStreamOptions,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai/compat";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { filterResponseCitations, type HandoffPlan } from "./handoff.ts";
import {
	HANDOFF_INSTRUCTIONS,
	SUMMARIZATION_PROMPT,
	TURN_PREFIX_SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
} from "./prompts.ts";
import { assertSummaryContent } from "./summary-format.ts";
import { SUMMARIZATION_SYSTEM_PROMPT, serializeMessagesForSummary } from "./utils.ts";

/**
 * Returns an error message when a summarization response cannot safely be persisted.
 * A length stop contains partial text and must not become a session checkpoint.
 */
export function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		return `${label} failed: generation hit the token cap and the summary is incomplete`;
	}
	return undefined;
}

function checkpointText(response: AssistantMessage, label: string, signal?: AbortSignal): string {
	const failure = getSummarizationFailure(response, label);
	if (failure) throw new Error(failure);
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error(`${label} attempted to call a tool`);
	}
	// Explicit cancellation is handled by the caller before commit. An upstream abort
	// without local cancellation must not turn a partial response into a checkpoint.
	if (response.stopReason !== "stop" && !(signal?.aborted && response.stopReason === "aborted")) {
		throw new Error(`${label} failed: incomplete summary (${response.stopReason})`);
	}
	const text = contentText(response.content);
	assertSummaryContent(text, label);
	return text;
}

function createSummarizationOptions(
	model: Model<any>,
	apiKey: string | undefined,
	headers: Record<string, string> | undefined,
	env: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
	thinkingLevel: ThinkingLevel | undefined,
	sessionId: string | undefined,
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { signal, apiKey, headers, env, sessionId };
	if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
		options.reasoning = thinkingLevel;
	}
	return options;
}

/** Client-observed timing of one summary request. */
export interface SummarizationCallMetrics {
	kind: "history" | "turn_prefix";
	/** Wall time of the whole call, including retries and their backoff. */
	durationMs: number;
	/** Number of provider attempts, 1 when no retry happened. */
	attempts: number;
	/** Time from the start of the final attempt to its first thinking block, when one streamed. */
	firstThinkingMs?: number;
	/** Time from the start of the final attempt to its first text block, when one streamed. */
	firstTextMs?: number;
	firstTokenMs?: number;
	firstTokenKind?: "text" | "toolcall" | "thinking";
	firstVisibleTextMs?: number;
}

type SummarizationTiming = Omit<SummarizationCallMetrics, "kind">;

/**
 * Shared choke point for every compaction/branch-summary summarization call. Wraps the
 * single LLM call in {@link retryAssistantCall} so transient stream drops (e.g.
 * `terminated`, socket close) honor the configured retry policy instead of failing
 * the whole compaction on the first attempt. Deterministic errors and aborts return
 * immediately (see {@link retryAssistantCall}).
 */
export async function completeSummarization(
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	return (await completeTimedSummarization(model, context, options, streamFn, retry, callbacks)).response;
}

async function completeTimedSummarization(
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
): Promise<{ response: AssistantMessage; timing: SummarizationTiming }> {
	// Avoid cache writes for one-off summaries. Reuse caller-supplied routing when available;
	// callers without a session ID, including branch summaries, receive a fresh routing ID.
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: "none",
		sessionId: options.sessionId ?? uuidv7(),
	};
	const startedAt = performance.now();
	let attempts = 0;
	let firstThinkingMs: number | undefined;
	let firstTextMs: number | undefined;
	let firstDelta: Partial<SummarizationTiming> = {};
	const produce = async (): Promise<AssistantMessage> => {
		attempts++;
		firstThinkingMs = undefined;
		firstTextMs = undefined;
		firstDelta = {};
		if (!streamFn) return completeSimple(model, context, requestOptions);
		const attemptStartedAt = performance.now();
		const stream = await streamFn(model, context, requestOptions);
		for await (const event of stream) {
			if (
				(event.type === "thinking_delta" || event.type === "text_delta" || event.type === "toolcall_delta") &&
				event.delta
			) {
				const elapsed = performance.now() - attemptStartedAt;
				if (firstDelta.firstTokenMs === undefined) {
					firstDelta.firstTokenMs = elapsed;
					firstDelta.firstTokenKind =
						event.type === "thinking_delta" ? "thinking" : event.type === "text_delta" ? "text" : "toolcall";
				}
				if (event.type === "text_delta" && event.delta.trim()) firstDelta.firstVisibleTextMs ??= elapsed;
			}
			if (firstThinkingMs === undefined && event.type === "thinking_start") {
				firstThinkingMs = performance.now() - attemptStartedAt;
			} else if (firstTextMs === undefined && event.type === "text_start") {
				firstTextMs = performance.now() - attemptStartedAt;
			}
		}
		return stream.result();
	};
	const response = await retryAssistantCall(produce, retry, requestOptions.signal, callbacks);
	return {
		response,
		timing: {
			...firstDelta,
			durationMs: performance.now() - startedAt,
			attempts,
			...(firstThinkingMs !== undefined ? { firstThinkingMs } : {}),
			...(firstTextMs !== undefined ? { firstTextMs } : {}),
		},
	};
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<string> {
	return (
		await generateSummaryWithUsage(
			currentMessages,
			model,
			_reserveTokens,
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
		)
	).text;
}

/** Build the provider context for a standalone summary request. */
function buildSummarizationContext(promptText: string): TranscriptContext {
	return normalizeContext({
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: promptText }],
				timestamp: Date.now(),
			},
		],
	});
}

/** Generate or update a conversation summary and return its provider usage. */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	handoff?: HandoffPlan,
): Promise<{ text: string; usage: Usage; metrics: SummarizationCallMetrics }> {
	// Use update prompt if we have a previous summary, otherwise initial prompt
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom types like bashExecution, custom, etc.)
	const conversationText = serializeMessagesForSummary(currentMessages, handoff);

	// Build the prompt with conversation wrapped in tags
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;
	if (handoff) promptText += `\n\n${HANDOFF_INSTRUCTIONS}`;

	const completionOptions = createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);

	const { response, timing } = await completeTimedSummarization(
		model,
		buildSummarizationContext(promptText),
		completionOptions,
		streamFn,
		retry,
		callbacks,
	);

	const text = filterResponseCitations(
		checkpointText(response, "Summarization", signal),
		handoff,
		currentMessages,
		previousSummary,
	);
	return { text, usage: response.usage, metrics: { kind: "history", ...timing } };
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
export async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	env?: Record<string, string>,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	customInstructions?: string,
	handoff?: HandoffPlan,
): Promise<{ text: string; usage: Usage; metrics: SummarizationCallMetrics }> {
	const conversationText = serializeMessagesForSummary(messages, handoff);
	let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	if (handoff) promptText += `\n\n${HANDOFF_INSTRUCTIONS}`;
	if (customInstructions) {
		promptText = `${promptText}\n\nAdditional focus: ${customInstructions}`;
	}

	const { response, timing } = await completeTimedSummarization(
		model,
		buildSummarizationContext(promptText),
		createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId),
		streamFn,
		retry,
		callbacks,
	);

	const text = filterResponseCitations(
		checkpointText(response, "Turn prefix summarization", signal),
		handoff,
		messages,
	);
	return { text, usage: response.usage, metrics: { kind: "turn_prefix", ...timing } };
}
