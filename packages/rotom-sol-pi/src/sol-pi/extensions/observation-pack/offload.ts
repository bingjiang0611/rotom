import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { buildSessionContext, estimateTokens as estimateMessageTokens, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { OFFLOAD_COPY } from "../../constants/copy.ts";
import { runtimeRoot } from "../../runtime-paths.ts";
import { formatSavingsCount, showSolPiSavings } from "../../tui.ts";
import type { Ledger } from "./ledger.ts";
import type { Projection } from "./projection.ts";
import {
	createObservation, eligible, ensureStored, estimateTokens, isObservationId, verifyStored,
	type ArchiveStamp, type ObservationData, THRESHOLD_BYTES,
} from "./observation.ts";

export const OFFLOAD_MIN_BYTES = 1536;
export const OFFLOAD_EXCERPT_BYTES = 200;
export const OFFLOAD_TARGET_RATIO = 0.6;
export const OFFLOAD_ENTRY = "sol-pi-compaction-offload";

export type OffloadRecord = {
	version: 1;
	toolCallIds: string[];
	observationIds: string[];
	afterAssistantEntryId: string;
	estimatedTokensBefore: number;
	estimatedTokensAfter: number;
	thresholdTokens: number;
};

export function offloadPlaceholderFor(observation: ObservationData): string | undefined {
	const header = [
		"[older tool result offloaded before compaction]",
		`id: ${observation.id}`,
		`tool: ${observation.toolName}`,
		`original_bytes: ${observation.bytes}`,
		`original_lines: ${observation.lines}`,
		`retrieve: call obs_recall with {"id":"${observation.id}","offset":0}; continue with returned next_offset`,
	].join("\n");
	if (Buffer.byteLength(header, "utf8") > 512) return undefined;
	const budget = Math.min(OFFLOAD_EXCERPT_BYTES, 512 - Buffer.byteLength(header, "utf8") - 1);
	let excerpt = "";
	for (const line of observation.text.slice(0, budget + 1).split(/(?<=\n)/u)) {
		if (Buffer.byteLength(excerpt + line, "utf8") > budget) break;
		excerpt += line;
	}
	const placeholder = excerpt ? `${header}\n${excerpt}` : header;
	return Buffer.byteLength(placeholder, "utf8") > observation.bytes / 2 ? undefined : placeholder;
}

export function offloadCandidate(message: AgentMessage, root: string, includeLarge = false) {
	if (!eligible(message) || message.toolName === "obs_recall") return undefined;
	const observation = createObservation(message, root, OFFLOAD_MIN_BYTES);
	if (!observation || (!includeLarge && observation.bytes > THRESHOLD_BYTES)) return undefined;
	const placeholder = offloadPlaceholderFor(observation);
	if (!placeholder) return undefined;
	return { toolCallId: message.toolCallId, observation, placeholder };
}

export function selectOffloadCandidates(messages: readonly AgentMessage[], root: string, offloaded: ReadonlySet<string>, includeLarge = false) {
	const seen = new Set(offloaded);
	return messages.flatMap((message) => {
		if (message.role !== "toolResult" || seen.has(message.toolCallId)) return [];
		seen.add(message.toolCallId);
		const candidate = offloadCandidate(message, root, includeLarge);
		return candidate ? [candidate] : [];
	});
}

function isRecord(data: unknown): data is OffloadRecord {
	if (!data || typeof data !== "object") return false;
	const record = data as Partial<OffloadRecord>;
	return record.version === 1 &&
		Array.isArray(record.toolCallIds) && record.toolCallIds.length > 0 &&
		record.toolCallIds.every((id) => typeof id === "string" && id.length > 0) &&
		Array.isArray(record.observationIds) && record.observationIds.every((id) => typeof id === "string" && isObservationId(id)) &&
		record.toolCallIds.length === record.observationIds.length &&
		typeof record.afterAssistantEntryId === "string" && record.afterAssistantEntryId.length > 0 &&
		[record.estimatedTokensBefore, record.estimatedTokensAfter, record.thresholdTokens].every(
			(value) => typeof value === "number" && Number.isFinite(value),
		);
}

export type ArchiveEntry = { type: "custom"; customType: string; data?: unknown };
export type ResultEntry =
	| { type: "message"; id: string; message: { role: "toolResult"; toolCallId: string } }
	| { type: "context_edit"; targetId: string };

/** An edited source cannot authorize recall of any replacement. A reused ID is
 * also ambiguous, even when its first result was already compacted out. */
export function resultEntries(branch: readonly (SessionEntry | ResultEntry)[]) {
	const sources = new Map<string, string | null>();
	const edited = new Set<string>();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "context_edit") edited.add(entry.targetId);
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const call = entry.message.toolCallId;
		sources.set(call, sources.has(call) || edited.has(entry.id) ? null : entry.id);
	}
	return sources;
}

export function displayKey(sessionId: string, entryId: string | undefined, observationId: string) {
	return sessionId + "\0" + (entryId ?? "") + "\0" + observationId;
}

export function offloadRecords(branch: readonly (SessionEntry | ArchiveEntry | ResultEntry)[]): OffloadRecord[] {
	return branch.flatMap((entry) => entry.type === "custom" && entry.customType === OFFLOAD_ENTRY && isRecord(entry.data)
		? [entry.data] : []);
}

type Snapshot = {
	usageEntryId?: string | null;
	messages: readonly AgentMessage[];
	contextWindow: number | undefined;
	canCallTool: (name: string) => boolean;
	isCurrent: () => boolean;
};
type Receipt = { estimatedTokensAfter: number; entryId: string };
type DeferredEvent = SessionBeforeCompactEvent & {
	deferOffload?: (commit: (snapshot: Snapshot) => Promise<Receipt | undefined>) => void;
};

function latestRecord(branch: readonly SessionEntry[]) {
	// Edits and later compactions may change what the last receipt covered.
	const entry = branch.findLast((item) => item.type === "context_edit" || item.type === "compaction" || item.type === "model_change" ||
		(item.type === "custom" && item.customType === OFFLOAD_ENTRY));
	return entry?.type === "custom" && isRecord(entry.data) ? { id: entry.id, data: entry.data } : undefined;
}

/** A repeated threshold check can reuse a confirmed receipt only while its sources are still readable. */
async function verifyRecord(branch: readonly SessionEntry[], root: string, record: OffloadRecord): Promise<boolean> {
	const pending = new Map(record.toolCallIds.map((id, i) => [id, record.observationIds[i]]));
	for (let i = branch.length - 1; pending.size && i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const id = pending.get(entry.message.toolCallId);
		if (!id) continue;
		const candidate = offloadCandidate(entry.message, root, true);
		if (!candidate || candidate.observation.id !== id) return false;
		await verifyStored(candidate.observation);
		pending.delete(entry.message.toolCallId);
	}
	return pending.size === 0;
}

/** Only enabled callers register this handler. Forecasting never invokes an effectful hook. */
export function createCompactionOffload(
	pi: ExtensionAPI,
	ledgerFor: (ctx: ExtensionContext) => Ledger,
	preview: (view: Projection) => readonly AgentMessage[],
	includeLarge: boolean,
	verified: Map<string, ArchiveStamp>,
) {
	// Pi can publish an in-memory entry before appendEntry throws. It remains
	// readable, but is never treated as a confirmed successful defer.
	const unknown = new WeakSet<OffloadRecord>();
	const log = async (ctx: ExtensionContext, entry: Record<string, unknown>) => {
		try {
			await ledgerFor(ctx)(entry);
		} catch {
			console.error("[observationpack] compaction offload ledger write failed");
		}
	};

	async function commit(event: DeferredEvent, ctx: ExtensionContext, snapshot: Snapshot): Promise<Receipt | undefined> {
		const current = () => !event.signal?.aborted && snapshot.isCurrent() && snapshot.canCallTool("obs_recall");
		if (!current()) return undefined;
		const { preparation } = event;
		const before = preparation.tokensBefore;
		let after = before;
		const threshold = snapshot.contextWindow === undefined ? undefined :
			snapshot.contextWindow - preparation.settings.reserveTokens;
		let reason = "store_failed";
		let candidateCount = 0, originalBytes = 0;
		const metadata = () => ({ before, after, T: threshold ?? null, candidates: candidateCount, originalBytes });
		const native = () => log(ctx, { event: "offload_native", reason, ...metadata() });
		try {
			if (threshold === undefined) {
				reason = "no_context_window";
				await native();
				return undefined;
			}
			const branch = ctx.sessionManager.getBranch();
			const assistant = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
			const usageId = snapshot.usageEntryId === undefined ? assistant?.id : snapshot.usageEntryId;
			const latest = latestRecord(branch);
			const root = runtimeRoot(ctx);
			const sources = resultEntries(branch);
			if (latest && !unknown.has(latest.data) && usageId === latest.data.afterAssistantEntryId &&
				threshold === latest.data.thresholdTokens && latest.data.toolCallIds.every(id => sources.get(id))) {
				after = latest.data.estimatedTokensAfter + Math.max(0, before - latest.data.estimatedTokensBefore);
				if (after > threshold || !await verifyRecord(branch, root, latest.data) || !current()) return undefined;
				await log(ctx, { event: "offload_defer_stale", afterAssistantEntryId: usageId, ...metadata() });
				return { estimatedTokensAfter: after, entryId: latest.id };
			}
			const { messages } = snapshot;
			const visible = new Map(messages.flatMap(m => m.role === "toolResult" ? [[m.toolCallId, m] as const] : []));
			const offloaded = new Set(offloadRecords(branch).flatMap(record => record.toolCallIds));
			for (const [call, id] of sources) if (id === null) offloaded.add(call);
			const candidates = selectOffloadCandidates([
				...preparation.messagesToSummarize, ...preparation.turnPrefixMessages,
			], root, offloaded, includeLarge).filter(({ observation, toolCallId }) => {
				const shown = visible.get(toolCallId);
				return shown && eligible(shown) && shown.toolName === observation.toolName &&
					shown.content.map(part => part.type === "text" ? part.text : "").join("\n") === observation.text;
			});
			candidateCount = candidates.length;
			originalBytes = candidates.reduce((sum, c) => sum + c.observation.bytes, 0);
			if (candidates.length === 0) {
				reason = "no_candidates";
				await native();
				return undefined;
			}
			// Archived text joins blocks with newlines. Those separators are not
			// part of Pi's projected message size, so price both sides as sent.
			const saved = candidates.reduce((sum, { toolCallId, placeholder }) =>
				sum + estimateMessageTokens(visible.get(toolCallId)!) - estimateTokens(placeholder), 0);
			const system = getCurrentSystemMessage(messages);
			const contextEstimate = (system ? estimateMessageTokens(system) : estimateTokens(ctx.getSystemPrompt())) +
				messages.reduce((sum, message) => sum + (message.role === "system" ? 0 : estimateMessageTokens(message)), 0);
			after = before * (1 - saved / contextEstimate);
			if (!assistant || threshold <= 0 || !Number.isFinite(after) || after < 0 || after > OFFLOAD_TARGET_RATIO * threshold) {
				reason = "insufficient_savings";
				await native();
				return undefined;
			}
			const staged = new Map<string, ArchiveStamp>();
			for (const { observation, toolCallId } of candidates) {
				const id = sources.get(toolCallId);
				if (!id) return undefined;
				const key = displayKey(ctx.sessionManager.getSessionId(), id, observation.id);
				staged.set(key, await ensureStored(observation));
			}
			if (!current() || latestRecord(ctx.sessionManager.getBranch())?.id !== latest?.id) return undefined;
			const record: OffloadRecord = {
				version: 1,
				toolCallIds: candidates.map((candidate) => candidate.toolCallId),
				observationIds: candidates.map((candidate) => candidate.observation.id),
				afterAssistantEntryId: usageId ?? assistant.id,
				estimatedTokensBefore: before, estimatedTokensAfter: after, thresholdTokens: threshold,
			};
			reason = "record_append_failed";
			unknown.add(record);
			pi.appendEntry(OFFLOAD_ENTRY, record);
			const confirmed = latestRecord(ctx.sessionManager.getBranch());
			if (confirmed?.data !== record) {
				await native();
				return undefined;
			}
			unknown.delete(record);
			for (const [key, saved] of staged) verified.set(key, saved);
			await log(ctx, {
				event: "offload_defer", offloaded: candidates.length,
				placeholderBytes: candidates.reduce((sum, c) => sum + Buffer.byteLength(c.placeholder, "utf8"), 0),
				...metadata(),
			});
			try {
				showSolPiSavings(ctx, "Observation Pack", OFFLOAD_COPY.deferred(formatSavingsCount(saved, OFFLOAD_COPY.offloadedTokens)));
			} catch {
				console.error("[observationpack] compaction offload notification failed");
			}
			return { estimatedTokensAfter: after, entryId: confirmed.id };
		} catch {
			console.error(`[observationpack] compaction offload failed: ${reason}`);
			await native();
			return undefined;
		}
	}

	pi.on("session_before_compact", async (event: DeferredEvent, ctx) => {
		if (event.reason !== "threshold") return undefined;
		if (event.deferOffload) {
			event.deferOffload(snapshot => commit(event, ctx, snapshot));
			return undefined;
		}
		// Upstream Pi has no deferred phase. Reproduce the same request view
		// without incrementing send counters or writing placeholder rows.
		const branchEntries = ctx.sessionManager.getBranch();
		const sessionId = ctx.sessionManager.getSessionId();
		const canCallTool = (name: string) => pi.getActiveTools?.().includes(name) ?? true;
		const messages = preview({
			branchEntries, sessionId, canCallTool, messages: buildSessionContext(branchEntries).messages,
		});
		const anchor = branchEntries.at(-1)?.id;
		const receipt = await commit(event, ctx, {
			messages, contextWindow: ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow, canCallTool,
			isCurrent: () => ctx.sessionManager.getSessionId() === sessionId && ctx.sessionManager.getBranch().at(-1)?.id === anchor,
		});
		return receipt ? { cancel: true } : undefined;
	});
}
