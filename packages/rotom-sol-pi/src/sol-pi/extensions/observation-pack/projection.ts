/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { currentArchive, type ArchiveStamp, describeObservation, FULL_SENDS, isObservationId, eligible,
	placeholderFor, THRESHOLD_BYTES, type ObservationData } from "./observation.ts";
import { OFFLOAD_ENTRY, OFFLOAD_MIN_BYTES, displayKey, offloadRecords, offloadPlaceholderFor, resultEntries,
	type ArchiveEntry, type ResultEntry } from "./offload.ts";

/** The same strategy is used for all requests and threshold checks in a session. */
export type Strategy = "A" | "B" | "C";
export type Projection = {
	sessionId: string;
	messages: readonly AgentMessage[];
	branchEntries: readonly (SessionEntry | ResultEntry)[];
	getCustomEntries?: (customType: string) => readonly ArchiveEntry[];
	canCallTool: (name: string) => boolean;
	invalidateUsage?: () => void;
	memoryOnly?: boolean;
};

export type RecallReference = { id: string; offset: number; nextOffset: number; eof: boolean };

function recallReference(details: unknown): RecallReference | undefined {
	if (!details || typeof details !== "object") return undefined;
	const { id, offset, nextOffset, eof } = details as Partial<RecallReference>;
	if (
		typeof id !== "string" || !isObservationId(id) ||
		typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
		typeof nextOffset !== "number" || !Number.isSafeInteger(nextOffset) || nextOffset < offset ||
		typeof eof !== "boolean"
	) return undefined;
	return { id, offset, nextOffset, eof };
}

function recallPlaceholder(source: RecallReference): string {
	return [
		`[recalled page replaced after its first ${FULL_SENDS} provider requests]`,
		`id: ${source.id}`,
		"tool: obs_recall",
		`offset: ${source.offset}`,
		`next_offset: ${source.eof ? null : source.nextOffset}`,
		`eof: ${source.eof}`,
		`retrieve: call obs_recall with ${JSON.stringify({ id: source.id, offset: source.offset })} to re-read this page`,
		source.eof
			? "[this page reaches source EOF; it does not prove earlier pages were read]"
			: `continue: call obs_recall with ${JSON.stringify({ id: source.id, offset: source.nextOffset })}`,
	].join("\n");
}

type Display = { index: number; key: string; observation: ObservationData } & (
	| { kind: "offload"; placeholder: string }
	| { kind: "pack"; placeholder?: string; recall?: RecallReference; previousSends: number }
);

export type Policy = {
	strategy: Strategy;
	compactionOffload: boolean;
	sentCounts: ReadonlyMap<string, number>;
};

/**
 * Predict a request without running the context hook. Content identities, not just
 * call IDs, bind archived bytes to a particular result on this branch.
 */
export function displayPlan(view: Projection, policy: Policy) {
	const displays: Display[] = [];
	const canRecall = view.canCallTool("obs_recall");
	if (!canRecall && !view.invalidateUsage) return { displays, requestIndex: 0 };
	const sources = resultEntries(view.branchEntries);
	const offloaded = new Map<string, string>();
	if (policy.compactionOffload || view.invalidateUsage) {
		const custom = view.getCustomEntries?.(OFFLOAD_ENTRY) ?? view.branchEntries;
		for (const record of offloadRecords(custom)) {
			record.toolCallIds.forEach((id, i) => offloaded.set(id, record.observationIds[i]!));
		}
	}

	// On resume use the number of following assistant messages for results with
	// no in-memory counter. Processing the selected actions forwards still lets
	// a retained source restore a later recall page on a fork.
	let assistantCount = 0;
	for (let index = view.messages.length - 1; index >= 0; index--) {
		const message = view.messages[index]!;
		if (message.role === "assistant") assistantCount++;
		if (message.role !== "toolResult" || !message.content?.length || !eligible(message)) continue;
		const entryId = sources.get(message.toolCallId);
		const archivedId = offloaded.get(message.toolCallId);
		const data = describeObservation(message, archivedId ? OFFLOAD_MIN_BYTES : THRESHOLD_BYTES);
		if (!data) continue;
		if (!canRecall || entryId === null || (archivedId === data.id && !policy.compactionOffload)) {
			// A newly ambiguous call or disabled tool can also expand an older receipt.
			if (archivedId === data.id || assistantCount > FULL_SENDS) view.invalidateUsage?.();
			continue;
		}
		const recall = message.toolName === "obs_recall" ? recallReference(message.details) : undefined;
		if (message.toolName === "obs_recall" && !recall) continue;
		const key = displayKey(view.sessionId, entryId, data.id) + (recall
			? `:${recall.id}:${recall.offset}:${recall.nextOffset}:${recall.eof}` : "");
		if (data.id === archivedId && message.toolName !== "obs_recall") {
			const placeholder = offloadPlaceholderFor(data);
			if (placeholder) displays.push({ kind: "offload", index, key, observation: data, placeholder });
			continue;
		}
		if (data.bytes <= THRESHOLD_BYTES) continue;

		const previousSends = policy.sentCounts.get(key) ?? assistantCount;
		let placeholder: string | undefined;
		if (policy.strategy === "A" && previousSends >= FULL_SENDS) {
			placeholder = recall ? recallPlaceholder(recall) : placeholderFor(data);
		} else if (policy.strategy === "B" && !recall &&
			!["read", "edit", "write", "codemode"].includes(message.toolName) &&
			/^(?:INFO|DEBUG|TRACE|\[(?:INFO|DEBUG|TRACE)\])[ :\t]/u.test(data.text)) {
			placeholder = placeholderFor(data, true);
		}
		displays.push({ kind: "pack", index, key, observation: data, recall, previousSends, placeholder });
	}
	return { displays: displays.reverse(), requestIndex: assistantCount + 1 };
}

export function projectMessages(view: Projection, policy: Policy, verified: ReadonlyMap<string, ArchiveStamp>): readonly AgentMessage[] {
	let result: AgentMessage[] | undefined;
	let expanded = false;
	for (const display of displayPlan(view, policy).displays) {
		if (display.placeholder === undefined) continue;
		const saved = verified.get(display.key);
		if (!saved || (!view.memoryOnly && !currentArchive(saved))) {
			// A cold/forked projection or an inaccessible object can restore raw
			// bytes. A previous provider receipt may only have counted the pointer.
			if (display.kind === "offload" || display.previousSends > 0) expanded = true;
			continue;
		}
		const message = view.messages[display.index]!;
		if (message.role !== "toolResult") continue;
		result ??= view.messages.slice();
		result[display.index] = { ...message, content: [{ type: "text", text: display.placeholder }] };
	}
	if (expanded) view.invalidateUsage?.();
	return result ?? view.messages;
}
