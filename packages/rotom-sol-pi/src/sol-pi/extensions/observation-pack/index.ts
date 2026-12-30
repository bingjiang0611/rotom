/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
/**
 * ObservationPack - keep large tool results reachable without replaying them.
 *
 * By default a large result is sent in full for its first few provider requests, then
 * replaced with a short, stable placeholder for every later request. The
 * original bytes are archived by observation id outside the provider context,
 * and the agent pulls exact pages back with the registered `obs_recall` tool.
 *
 * The mechanism never edits stored history. It rewrites only at the projection
 * layer (`pi.on("context")`), so the stored session stays intact and recall
 * keeps working after native compaction or a session resume. Pi hands context
 * handlers a structured clone of the conversation, and the placeholder replaces
 * the content of that clone's message objects in place: since Pi 0.87 a handler
 * that returns different message objects makes Pi collapse every
 * mid-conversation system message (prompt and tool-declaration deltas) into one
 * leading system message, which breaks the provider's cached prefix on every
 * later request. Pi 0.84 sends the edited clone too, so the handler returns
 * nothing on every version.
 *
 * Storage lives under the active Pi session directory.
 */

import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { RECALL_COPY } from "../../constants/copy.ts";
import { runtimeRoot } from "../../runtime-paths.ts";
import { formatSavingsCount, renderSolPiTool, showSolPiSavings } from "../../tui.ts";
import { createLedger, type Ledger } from "./ledger.ts";
import { createCompactionOffload } from "./offload.ts";
import { displayPlan, projectMessages, type Projection, type Policy, type RecallReference } from "./projection.ts";
import {
	type ArchiveStamp,
	archiveStamp,
	currentArchive,
	countLines,
	atRoot,
	ensureStored,
	estimateTokens,
	FULL_SENDS,
	isObservationId,
	verifyStored,
	observationPath,
	type RecallChunk,
	readRecallChunk,
	recallSource,
} from "./observation.ts";

const RECALL_MAX_BYTES = 16 * 1024;
const RECALL_MAX_LINES = 400;
const RECALL_HEADER_RESERVE_BYTES = 512;
const RECALL_HEADER_LINES = 2;

const RECALL_LIMITS = {
	maxBytes: RECALL_MAX_BYTES - RECALL_HEADER_RESERVE_BYTES,
	maxLines: RECALL_MAX_LINES - RECALL_HEADER_LINES,
};

function recallText(id: string, offset: number, chunk: RecallChunk): string {
	return [
		// The text-only tool consumer needs a terminal cursor; numeric byte-end
		// metadata stays unchanged for ledger and persisted-page validation.
		`[obs_recall id=${id} offset=${offset} next_offset=${chunk.eof ? null : chunk.nextOffset} eof=${chunk.eof}]`,
		`[chunk_bytes=${chunk.bytes} chunk_lines=${chunk.lines}; ${RECALL_COPY.chunkHint(chunk.eof)}]`,
		chunk.text,
	].join("\n");
}

async function verifyRecall(
	ctx: ExtensionContext, source: RecallReference, text: string, prior?: ArchiveStamp,
): Promise<ArchiveStamp> {
	// Details identify the source, not proof that it is still reachable. Compare
	// this bounded page before replacing any evidence; missing/changed storage
	// (including a fork without the source) must leave the original result intact.
	const original = recallSource(ctx.sessionManager.getBranch(), source.id);
	const path = observationPath(runtimeRoot(ctx), source.id);
	if (prior?.path === path && currentArchive(prior)) return prior;
	const saved = archiveStamp(path);
	if (!saved) throw new Error("Stored recall source is unavailable");
	const chunk = await readRecallChunk(saved.path, source.offset, RECALL_LIMITS, original);
	if (
		!currentArchive(saved) || chunk.nextOffset !== source.nextOffset || chunk.eof !== source.eof ||
		recallText(source.id, source.offset, chunk) !== text
	) throw new Error("Stored recall page does not match the original result");
	return saved;
}

// Older Pi versions accept additional events, but never invoke this Rotom-only hook.
type ProjectionHook = {
	on(event: "session_compaction_projection", handler: (view: Projection) => readonly AgentMessage[]): void;
};

export function createObservationPackExtension(options: { compactionOffload?: boolean } = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const sentCounts = new Map<string, number>();
		const ledgers = new Map<string, Ledger>();
		const ledgerFor = (ctx: ExtensionContext): Ledger => {
			const root = runtimeRoot(ctx);
			let ledger = ledgers.get(root);
			if (!ledger) {
				const append = createLedger(join(root, "observation-pack", "ledger.jsonl"));
				ledger = async entry => {
					// Bookkeeping cannot expand a verified result after sizing.
					try { await append(entry); }
					catch { console.error("[observationpack] ledger write failed"); }
				};
				ledgers.set(root, ledger);
			}
			return ledger;
		};

		const strategy = process.env.ROTOM_EVAL_OBSERVATION_STRATEGY;
		const policy: Policy = {
			strategy: strategy === "B" || strategy === "C" ? strategy : "A",
			compactionOffload: options.compactionOffload === true,
			sentCounts,
		};
		// A restored branch may reference an object in another session. Count
		// savings only after a successful validation or commit in this session.
		const verified = new Map<string, ArchiveStamp>();
		const preview = (view: Projection) => projectMessages(view, policy, verified);
		(pi as ExtensionAPI & ProjectionHook).on("session_compaction_projection", preview);
		if (policy.compactionOffload) createCompactionOffload(pi, ledgerFor, preview, policy.strategy === "C", verified);

		pi.registerTool({
			name: "obs_recall",
			label: "Recall Observation",
			description: RECALL_COPY.description,
			promptSnippet: "Recall a paged excerpt from a previously replaced large tool result",
			renderShell: "self",
			parameters: Type.Object({
				id: Type.String({ description: "Observation id from a placeholder" }),
				offset: Type.Optional(Type.Integer({ minimum: 0, description: "Byte offset, default 0" })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				if (!isObservationId(params.id)) throw new Error(`Unknown observation id: ${params.id}`);
				const offset = params.offset ?? 0;
				const session = ctx.sessionManager;
				const scope = session.getSessionId();
				const leaf = session.getLeafId();
				const source = recallSource(session.getBranch(), params.id);
				let chunk: RecallChunk;
				try {
					chunk = await readRecallChunk(observationPath(runtimeRoot(ctx), params.id), offset, RECALL_LIMITS, source);
				} catch (error) {
					if (error instanceof Error && "code" in error && error.code === "ENOENT") {
						throw new Error(`Unknown observation id: ${params.id}`);
					}
					throw error;
				}
				const content = recallText(params.id, offset, chunk);
				if (Buffer.byteLength(content, "utf8") > RECALL_MAX_BYTES || countLines(content) > RECALL_MAX_LINES) {
					throw new Error("Recall output exceeded its hard limit");
				}
				await ledgerFor(ctx)({
					event: "recall",
					id: params.id,
					offset,
					bytes: chunk.bytes,
					lines: chunk.lines,
					nextOffset: chunk.nextOffset,
					eof: chunk.eof,
				});
				if (scope !== session.getSessionId()) throw new Error("Observation session changed");
				if (leaf !== session.getLeafId()) recallSource(session.getBranch(), params.id);
				return {
					content: [{ type: "text", text: content }],
					details: {
						id: params.id,
						offset,
						bytes: chunk.bytes,
						lines: chunk.lines,
						nextOffset: chunk.nextOffset,
						eof: chunk.eof,
					},
				};
			},
			renderCall(params, theme) {
				const offset = params.offset ?? 0;
				const base = new Text(theme.fg("dim", `Recall ${params.id} from byte ${offset}`), 0, 0);
				return renderSolPiTool(theme, "Observation Pack", "full observation replay avoided", base);
			},
			renderResult(result, { isPartial }, theme) {
				const details = result.details as { bytes?: number; lines?: number } | undefined;
				const base = new Text(
					theme.fg(
						isPartial ? "warning" : "dim",
						isPartial
							? "Recalling the requested slice..."
							: `Recalled ${details?.bytes ?? 0} bytes across ${details?.lines ?? 0} lines`,
					),
					0,
					0,
				);
				return renderSolPiTool(theme, "Observation Pack", "full observation replay avoided", base);
			},
		});

		pi.on("context", async (event, ctx: ExtensionContext) => {
			const { displays, requestIndex } = displayPlan({
				messages: event.messages,
				sessionId: ctx.sessionManager.getSessionId(),
				branchEntries: ctx.sessionManager.getBranch(),
				canCallTool: name => pi.getActiveTools?.().includes(name) ?? true,
			}, policy);
			if (!displays.length) return;
			const root = runtimeRoot(ctx);
			for (const display of displays) {
				const message = event.messages[display.index]!;
				if (message.role !== "toolResult") continue;
				const observation = atRoot(display.observation, root);
				const { placeholder } = display;
				try {
					const saved = verified.get(display.key);
					const current = saved?.path === observation.filePath && currentArchive(saved);
					if (display.kind === "offload") {
						if (!current) verified.set(display.key, await verifyStored(observation));
						await ledgerFor(ctx)({ event: "offload_placeholder", id: observation.id, tool: observation.toolName,
							originalBytes: observation.bytes, placeholderBytes: Buffer.byteLength(display.placeholder, "utf8") });
						message.content = [{ type: "text", text: display.placeholder }];
						continue;
					}
					const { recall, previousSends } = display;
					// A recall page points to its original archive, never to a copy.
					if (recall) {
						if (placeholder) verified.set(display.key, await verifyRecall(ctx, recall, observation.text, saved));
					} else if (!current) {
						const store = sentCounts.has(display.key) ? verifyStored : ensureStored;
						verified.set(display.key, await store(observation));
					}
					const metadata = {
						...(recall ?? { id: observation.id }), request: requestIndex, tool: observation.toolName,
						originalBytes: observation.bytes, originalLines: observation.lines,
						originalTokens: observation.tokens, contentHash: observation.contentHash,
					};
					if (!placeholder) {
						await ledgerFor(ctx)({ event: "full", ...metadata });
					} else {
						const placeholderTokens = estimateTokens(placeholder);
						const removedTokens = Math.max(0, observation.tokens - placeholderTokens);
						await ledgerFor(ctx)({
							event: "placeholder", ...metadata, sendNumber: previousSends + 1,
							placeholderBytes: Buffer.byteLength(placeholder, "utf8"), placeholderTokens, removedTokens,
						});
						if (previousSends === (policy.strategy === "B" ? 0 : FULL_SENDS)) {
							showSolPiSavings(ctx, "Observation Pack", formatSavingsCount(removedTokens, "context tokens avoided"));
						}
						message.content = [{ type: "text", text: placeholder }];
					}
					sentCounts.set(display.key, previousSends + 1);
				} catch (error) {
					// A projection or archive failure retains the complete message.
					verified.delete(display.key);
					const reason = error instanceof Error ? error.message : String(error);
					console.error(`[observationpack] fail-open for tool result: ${reason}`);
				}
			}
		});
	};
}

export {
	createObservation,
	FULL_SENDS,
	type Observation,
	PLACEHOLDER_EXCERPT_BYTES,
	placeholderFor,
	THRESHOLD_BYTES,
} from "./observation.ts";

export function registerObservationPack(pi: ExtensionAPI): void {
	createObservationPackExtension()(pi);
}

export default registerObservationPack;
