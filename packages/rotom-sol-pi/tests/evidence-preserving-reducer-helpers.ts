/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { createBashToolDefinition, type ExtensionContext, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import {
	createEvidencePreservingReducerExtension,
	REDUCER_RECEIPT_SCHEMA,
} from "../src/sol-pi/extensions/evidence-preserving-reducer/index.ts";
import { detailsFullOutputPath } from "../src/sol-pi/extensions/evidence-preserving-reducer/candidate.ts";
import { FakePi, FakeSessionManager, fakeContext, fakeToolContext } from "./helpers.ts";

export const ACTIVE_MODEL = {
	id: ["gpt-5.6", "sol"].join("-"),
	name: "GPT-5.6 SoL",
	api: "openai-responses",
	provider: "openai-codex",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
} satisfies Model<"openai-responses">;

export const REDUCER_MODEL = {
	id: "Deepseek-V4.1-Flash-1214",
	name: "DeepSeek V4.1 Flash",
	api: "openai-responses",
	provider: "tokenswitch",
	baseUrl: "https://example.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 4_096,
} satisfies Model<"openai-responses">;

export type Complete = (
	model: Model<string>,
	context: Context,
	options?: Record<string, unknown>,
) => Promise<AssistantMessage>;

export interface ModelReceipt {
	schema: string;
	source_sha256: string;
	status: "success" | "failure";
	uncertain: boolean;
	evidence: { kind: string; quote: string }[];
}

export interface CapturedCall {
	readonly context: Context;
	readonly model: Model<string>;
	readonly options: Record<string, unknown>;
}

export function useCleanupPaths() {
	const cleanupPaths: string[] = [];
	return {
		cleanupPaths,
		async storeRoot(): Promise<string> {
			const value = await mkdtemp(join(tmpdir(), "evidence-preserving-reducer-test-"));
			cleanupPaths.push(value);
			return value;
		},
		async cleanup(): Promise<void> {
			await Promise.all(cleanupPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
		},
	};
}

export function bashEvent(body: string, overrides: Partial<ToolResultEvent> = {}): ToolResultEvent {
	return {
		type: "tool_result",
		toolName: "bash",
		toolCallId: "call-1",
		input: { command: "pytest -q" },
		content: [{ type: "text", text: body }],
		details: undefined,
		isError: true,
		...overrides,
	} as ToolResultEvent;
}

export function fusedEvent(body: string, failed: boolean): ToolResultEvent {
	const marker = failed ? "[then_run:failed]" : "[then_run:succeeded]";
	const confirmation = "Successfully wrote 12 bytes to target.ts";
	return {
		type: "tool_result",
		toolName: "write",
		toolCallId: "write-1",
		input: { path: "target.ts", content: "export {};\n", then_run: { command: "npm test" } },
		content: failed
			? [{ type: "text", text: `${confirmation}\n\n${marker}\n\n${body}` }]
			: [
					{ type: "text", text: confirmation },
					{ type: "text", text: `${marker}\n${body}` },
				],
		details: { patch: "test patch" },
		isError: failed,
	} as ToolResultEvent;
}

export function failureReceipt(signal: string): (input: string) => ModelReceipt {
	return (input) => ({
		schema: REDUCER_RECEIPT_SCHEMA,
		source_sha256: sourceHash(input),
		status: "failure",
		uncertain: false,
		evidence: [{ kind: "failure", quote: signal }],
	});
}

/**
 * Run a command through Pi's own bash tool and shape the `tool_result` event
 * Pi would emit for it. A non-zero exit throws on Pi < 0.99 (the error text
 * becomes the content) and returns `isError: true` with `structuredContent`
 * since then. Pi never deletes the `pi-bash-*.log` it writes for a large
 * output, so its path is queued for cleanup.
 */
export async function realBashEvent(command: string, root: string, cleanupPaths: string[]): Promise<ToolResultEvent> {
	const event = await runRealBash(command, root);
	const text = event.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
	const fullOutputPath = detailsFullOutputPath(event.details) ?? text.match(/Full output:\s*([^\]\r\n]+)/u)?.[1]?.trim();
	if (fullOutputPath) cleanupPaths.push(fullOutputPath);
	return event;
}

async function runRealBash(command: string, root: string): Promise<ToolResultEvent> {
	const base = { type: "tool_result", toolName: "bash", toolCallId: "real-bash", input: { command } };
	const ctx = fakeToolContext(new FakeSessionManager([], "real-bash", root), { cwd: root });
	try {
		const result = (await createBashToolDefinition(root).execute(
			"real-bash",
			{ command },
			undefined,
			undefined,
			ctx,
		)) as { content: ToolResultEvent["content"]; details: unknown; structuredContent?: unknown; isError?: boolean };
		return {
			...base,
			content: result.content,
			details: result.details,
			...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
			isError: result.isError === true,
		} as ToolResultEvent;
	} catch (error) {
		return {
			...base,
			content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
			details: {},
			isError: true,
		} as ToolResultEvent;
	}
}

export function contextInput(context: Context): string {
	const message = context.messages[0];
	if (message?.role !== "user") throw new Error("reducer request omitted its user message");
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
}

export function sourceHash(input: string): string {
	const match = input.match(/source_sha256=([a-f0-9]{64})/u);
	if (!match?.[1]) throw new Error("request omitted source hash");
	return match[1];
}

export function modelComplete(
	body: string,
	receiptFactory: (input: string) => ModelReceipt,
	stopReason: AssistantMessage["stopReason"] = "stop",
	onCall?: (call: CapturedCall) => void,
): Complete {
	return async (model, context, options = {}) => {
		onCall?.({ model, context, options });
		const input = contextInput(context);
		const receipt = receiptFactory(input);
		return {
			role: "assistant",
			content: stopReason === "error" ? [] : [{ type: "text", text: JSON.stringify(receipt) }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: Math.ceil(body.length / 4),
				output: 90,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: Math.ceil(body.length / 4) + 90,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			...(stopReason === "error" ? { errorMessage: "model call failed" } : {}),
			timestamp: Date.now(),
		};
	};
}

export function loadReducerTest(
	root: string,
	complete: Complete,
	model: Model<string> | null = ACTIVE_MODEL,
	overrides: Partial<ExtensionContext> = {},
): { context: ExtensionContext; manager: FakeSessionManager; pi: FakePi } {
	const manager = new FakeSessionManager([], "reducer", root);
	const pi = new FakePi(manager);
	createEvidencePreservingReducerExtension()(pi.asExtensionApi());
	const context = fakeContext(manager, {
		model: model ?? undefined,
		modelRegistry: {
			find: (provider: string, modelId: string) =>
				provider === REDUCER_MODEL.provider && modelId === REDUCER_MODEL.id ? REDUCER_MODEL : undefined,
			complete,
		} as unknown as ExtensionContext["modelRegistry"],
		...overrides,
	});
	return { context, manager, pi };
}
