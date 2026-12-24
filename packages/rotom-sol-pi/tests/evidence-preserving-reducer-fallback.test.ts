/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createEvidencePreservingReducerExtension,
	REDUCER_RECEIPT_SCHEMA,
	validateReceipt,
} from "../src/sol-pi/extensions/evidence-preserving-reducer/index.ts";
import { archiveBody } from "../src/sol-pi/extensions/evidence-preserving-reducer/archive.ts";
import type { Complete } from "./evidence-preserving-reducer-helpers.ts";
import { FakePi, FakeSessionManager, fakeContext } from "./helpers.ts";
import {
	ACTIVE_MODEL,
	bashEvent,
	contextInput,
	failureReceipt,
	fusedEvent,
	loadReducerTest as load,
	modelComplete,
	realBashEvent,
	REDUCER_MODEL,
	sourceHash,
	useCleanupPaths,
	type ModelReceipt,
} from "./evidence-preserving-reducer-helpers.ts";

const { cleanupPaths, storeRoot, cleanup } = useCleanupPaths();

afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

describe("evidence-preserving reducer validation and fallback", () => {
	it.each([
		{
			name: "a fused then_run that exited non-zero reported as succeeded",
			event: (body: string) => ({
				...fusedEvent(body, false),
				content: [
					{ type: "text", text: "Successfully wrote 12 bytes to target.ts" },
					{ type: "text", text: `[then_run:succeeded]\n${body}\n\nCommand exited with code 7` },
				],
			}),
		},
		{
			name: "a fused [then_run:failed] result without isError",
			event: (body: string) => ({ ...fusedEvent(body, true), isError: false }),
		},
		{
			name: "a fused [then_run:succeeded] result with isError",
			event: (body: string) => ({ ...fusedEvent(body, false), isError: true }),
		},
		{
			name: "a bash result whose structured exit code is non-zero without isError",
			event: (body: string) =>
				bashEvent(body, {
					isError: false,
					structuredContent: { output: body, truncated: false, exit_code: 2, wall_time_seconds: 0.1 },
				} as Partial<ToolResultEvent>),
		},
		{
			name: "a bash result whose inline status line is non-zero without isError",
			event: (body: string) => bashEvent(`${body}\n\nCommand exited with code 2`, { isError: false }),
		},
	])("skips $name and journals exit-state-mismatch", async ({ event }) => {
		const root = await storeRoot();
		let calls = 0;
		const { context, manager, pi } = load(root, async () => {
			calls++;
			throw new Error("unexpected model call");
		});
		const body = `ERROR test target failed\n${"diagnostic output\n".repeat(400)}`;

		expect(await pi.emit("tool_result", event(body) as ToolResultEvent, context)).toBeUndefined();
		expect(calls).toBe(0);
		const entries = manager.customEntryData();
		expect(entries).toEqual([expect.objectContaining({ kind: "fallback", reason: "exit-state-mismatch" })]);
	});

	it("checks the exit status on the inline text before reading the full-output file", async () => {
		const root = await storeRoot();
		const fullBody = `ERROR full output\n${"full diagnostic\n".repeat(400)}`;
		const outputPath = join(tmpdir(), `pi-bash-${randomUUID()}.log`);
		await writeFile(outputPath, fullBody, { mode: 0o600 });
		cleanupPaths.push(outputPath);
		let calls = 0;
		const { context, manager, pi } = load(root, async () => {
			calls++;
			throw new Error("unexpected model call");
		});
		const inline = `full diagnostic\n\n[Showing lines 2-401 of 401. Full output: ${outputPath}]\n\nCommand exited with code 7`;
		const event = {
			...fusedEvent("", false),
			content: [
				{ type: "text", text: "Successfully wrote 12 bytes to target.ts" },
				{ type: "text", text: `[then_run:succeeded]\n${inline}` },
			],
			details: { fullOutputPath: outputPath },
		} as ToolResultEvent;

		expect(await pi.emit("tool_result", event, context)).toBeUndefined();
		expect(calls).toBe(0);
		expect(manager.customEntryData()).toContainEqual(
			expect.objectContaining({ kind: "fallback", reason: "exit-state-mismatch" }),
		);
	});

	it("trusts the structured exit code over output that only looks like a status line", async () => {
		const root = await storeRoot();
		const signal = "PASS all targets";
		const body = `${signal}\n${"diagnostic output\n".repeat(400)}Command exited with code 3`;
		const { context, pi } = load(
			root,
			modelComplete(body, (input) => ({
				schema: REDUCER_RECEIPT_SCHEMA,
				source_sha256: sourceHash(input),
				status: "success",
				uncertain: false,
				evidence: [{ kind: "summary", quote: signal }],
			})),
		);
		const event = bashEvent(body, {
			isError: false,
			structuredContent: { output: body, truncated: false, exit_code: 0, wall_time_seconds: 0.1 },
		} as Partial<ToolResultEvent>);

		const result = (await pi.emit("tool_result", event, context)) as { content: { text: string }[] } | undefined;
		expect(result?.content[0]?.text).toMatch(/status=success/u);
	});

	it.each([
		{ name: "inline", lines: 1_500 },
		{ name: "truncated", lines: 5_000 },
	])("reduces Pi's real failing bash result ($name) to a failure receipt", async ({ name, lines }) => {
		const root = await storeRoot();
		const signal = "ERROR real bash target failed";
		const event = await realBashEvent(`printf '%s\\n' '${signal}'; seq 1 ${lines}; exit 2 # make`, root, cleanupPaths);
		expect(event.isError).toBe(true);
		// The truncated run leaves Pi's full-output file behind; it must be queued for cleanup.
		expect(cleanupPaths.some((path) => basename(path).startsWith("pi-bash-"))).toBe(name === "truncated");
		const { context, manager, pi } = load(root, modelComplete("", failureReceipt(signal)));

		const result = (await pi.emit("tool_result", event, context)) as {
			content: { text: string }[];
			isError: boolean;
		};

		const receipt = result.content[0]?.text ?? "";
		expect(receipt).toMatch(/status=failure/u);
		expect(receipt).toContain(JSON.stringify(signal));
		expect(result.isError).toBe(true);
		const candidate = manager.customEntryData().find((entry) => entry.kind === "candidate");
		const archived = await readFile(String(candidate?.sourcePath), "utf8");
		expect(archived.startsWith(`${signal}\n1\n`)).toBe(true);
		expect(archived).toContain(`\n${lines}\n`);
	});

	it.each(["invented", "model-error"] as const)("fails open on %s", async (mode) => {
		const root = await storeRoot();
		const body = `ERROR real failure\n${"x".repeat(5000)}`;
		const { context, manager, pi } = load(
			root,
			modelComplete(
				body,
				(input) => ({
					schema: REDUCER_RECEIPT_SCHEMA,
					source_sha256: sourceHash(input),
					status: "failure",
					uncertain: false,
					evidence: [{ kind: "failure", quote: "ERROR invented failure" }],
				}),
				mode === "model-error" ? "error" : "stop",
			),
		);

		const result = await pi.emit("tool_result", bashEvent(body), context);

		expect(result).toBeUndefined();
		const fallbacks = manager.customEntryData().filter((entry) => entry.kind === "fallback");
		expect(
			fallbacks.some((entry) =>
				mode === "model-error"
					? entry.reason === "model-response-error" && entry.stopReason === "error"
					: entry.reason === "unverifiable-quote",
			),
		).toBe(true);
		if (mode === "invented") {
			// The rejected quote is described by digest and position only.
			const diagnostic = fallbacks.find((entry) => entry.reason === "unverifiable-quote")?.quoteDiagnostic;
			expect(diagnostic).toEqual({
				cause: "not-in-source",
				evidenceIndex: 0,
				evidenceCount: 1,
				quoteChars: "ERROR invented failure".length,
				quoteSha256: createHash("sha256").update("ERROR invented failure").digest("hex"),
				matchedPrefixChars: "ERROR ".length,
				matchedPrefixLine: 1,
				matchesWithoutAnsi: false,
				matchesWithCollapsedWhitespace: false,
			});
			expect(JSON.stringify(fallbacks)).not.toContain("invented");
		}
		// A returned response is billed even when its receipt is rejected.
		expect(manager.usageEntries()).toHaveLength(1);
	});

	it("diagnoses rejected quotes without keeping their text", async () => {
		const body = "collected 3 items\n\u001b[31mFAILED\u001b[0m tests/a.py::test_x\nE   assert   1 == 2\n";
		const archive = await archiveBody(await storeRoot(), body);
		const reject = (quote: unknown, kind: unknown = "failure") => {
			const raw = JSON.stringify({
				schema: REDUCER_RECEIPT_SCHEMA,
				source_sha256: archive.hash,
				status: "failure",
				uncertain: false,
				evidence: [{ kind: "summary", quote: "collected 3 items" }, { kind, quote }],
			});
			const checked = validateReceipt(raw, archive, body, true);
			expect(checked.ok).toBe(false);
			return checked.ok ? undefined : checked.quoteDiagnostic;
		};

		expect(reject("FAILED tests/a.py::test_x")).toMatchObject({
			cause: "not-in-source",
			evidenceIndex: 1,
			evidenceCount: 2,
			matchedPrefixChars: "FAILED".length,
			matchedPrefixLine: 2,
			matchesWithoutAnsi: true,
			matchesWithCollapsedWhitespace: false,
		});
		expect(reject("E assert 1 == 2")).toMatchObject({
			matchedPrefixChars: "E ".length,
			matchedPrefixLine: 3,
			matchesWithoutAnsi: false,
			matchesWithCollapsedWhitespace: true,
		});
		const tooLong = reject("x".repeat(601));
		expect(tooLong).toMatchObject({ cause: "too-long", quoteChars: 601 });
		expect(tooLong).not.toHaveProperty("matchedPrefixChars");
		expect(reject("collected", "note")).toMatchObject({ cause: "invalid-kind", quoteChars: 9 });
		expect(reject(42)).toEqual({ cause: "not-a-string", evidenceIndex: 1, evidenceCount: 2 });
	});

	it("keeps only the journal record on Pi releases without pi.appendUsage", async () => {
		const root = await storeRoot();
		const body = `ERROR real failure\n${"x".repeat(5000)}`;
		const manager = new FakeSessionManager([], "reducer", root);
		const pi = new FakePi(manager);
		Object.defineProperty(pi, "appendUsage", { value: undefined });
		createEvidencePreservingReducerExtension()(pi.asExtensionApi());
		const context = fakeContext(manager, {
			model: ACTIVE_MODEL,
			modelRegistry: {
				find: () => REDUCER_MODEL,
				complete: modelComplete(body, () => ({}) as ModelReceipt, "error"),
			} as unknown as ExtensionContext["modelRegistry"],
		});

		expect(await pi.emit("tool_result", bashEvent(body), context)).toBeUndefined();
		expect(manager.usageEntries()).toEqual([]);
		expect(manager.customEntryData()).toContainEqual(expect.objectContaining({ kind: "provider_response" }));
	});

	it("fails open when Pi cannot complete the nested model call", async () => {
		const root = await storeRoot();
		const body = `ERROR real failure\n${"x".repeat(5000)}`;
		const { context, manager, pi } = load(root, async () => {
			throw new Error("authentication is not configured");
		});

		expect(await pi.emit("tool_result", bashEvent(body), context)).toBeUndefined();
		expect(manager.customEntryData()).toContainEqual(
			expect.objectContaining({ kind: "fallback", reason: "model-call-exception" }),
		);
		expect(manager.usageEntries()).toEqual([]);
	});

	it("fails open when the configured reducer model is unavailable", async () => {
		const root = await storeRoot();
		const body = `ERROR real failure\n${"x".repeat(5000)}`;
		let calls = 0;
		const { context, manager, pi } = load(
			root,
			async () => {
				calls++;
				throw new Error("unexpected model call");
			},
			ACTIVE_MODEL,
			{
				modelRegistry: {
					find: () => undefined,
					complete: async () => {
						calls++;
						throw new Error("unexpected model call");
					},
				} as unknown as ExtensionContext["modelRegistry"],
			},
		);

		expect(await pi.emit("tool_result", bashEvent(body), context)).toBeUndefined();
		expect(calls).toBe(0);
		expect(manager.customEntryData()).toContainEqual(
			expect.objectContaining({ kind: "fallback", reason: "reducer-model-unavailable" }),
		);
	});

	it("fails open when Pi has no persistent session directory", async () => {
		const manager = new FakeSessionManager([], "ephemeral-session", "");
		const pi = new FakePi(manager);
		createEvidencePreservingReducerExtension()(pi.asExtensionApi());
		let calls = 0;
		const context = fakeContext(manager, {
			model: ACTIVE_MODEL,
			modelRegistry: {
				complete: async () => {
					calls++;
					throw new Error("unexpected model call");
				},
			} as unknown as ExtensionContext["modelRegistry"],
		});
		const body = `ERROR no session storage\n${"x".repeat(5000)}`;

		expect(await pi.emit("tool_result", bashEvent(body), context)).toBeUndefined();
		expect(calls).toBe(0);
	});

	it("reads only Pi output files in the system temporary directory", async () => {
		const root = await storeRoot();
		const fullBody = `ERROR full output\n${"full diagnostic\n".repeat(400)}`;
		const outputPath = join(tmpdir(), `pi-bash-${randomUUID()}.log`);
		await writeFile(outputPath, fullBody, { mode: 0o600 });
		cleanupPaths.push(outputPath);
		let input = "";
		const { context, manager, pi } = load(
			root,
			modelComplete(fullBody, (value) => {
				input = value;
				return {
					schema: REDUCER_RECEIPT_SCHEMA,
					source_sha256: sourceHash(value),
					status: "failure",
					uncertain: false,
					evidence: [{ kind: "failure", quote: "ERROR full output" }],
				};
			}),
		);

		await pi.emit(
			"tool_result",
			bashEvent("ERROR truncated", { details: { fullOutputPath: outputPath } }),
			context,
		);
		expect(input).toContain(fullBody);
		const candidate = manager.customEntryData().find((entry) => entry.kind === "candidate");
		expect(await readFile(String(candidate?.sourcePath), "utf8")).toBe(fullBody);

		const outsidePath = join(root, `pi-bash-${randomUUID()}.log`);
		await writeFile(outsidePath, `ERROR outside file\n${"outside\n".repeat(600)}`);
		const inlineBody = `ERROR inline output\n${"inline diagnostic\n".repeat(400)}`;
		input = "";
		await pi.emit(
			"tool_result",
			bashEvent(inlineBody, { toolCallId: "call-2", details: { fullOutputPath: outsidePath } }),
			context,
		);
		expect(input).toContain(inlineBody);
		expect(input).not.toContain("ERROR outside file");
	});

	it("does not delegate small or non-diagnostic output", async () => {
		const root = await storeRoot();
		let calls = 0;
		const { context, pi } = load(root, async () => {
			calls++;
			throw new Error("unexpected model call");
		});

		expect(await pi.emit("tool_result", bashEvent("ERROR short"), context)).toBeUndefined();
		expect(
			await pi.emit(
				"tool_result",
				bashEvent("x".repeat(5000), { input: { command: "rg symbol src" } }),
				context,
			),
		).toBeUndefined();
		expect(calls).toBe(0);
	});
});

describe("reasoning-model JSON receipt extraction", () => {
	it("scans past earlier brace objects and prefers the reducer receipt schema", async () => {
		const body = `ERROR broken target\n${"diagnostic line\n".repeat(400)}`;
		const archive = await archiveBody(await storeRoot(), body);
		const raw = JSON.stringify({
			schema: REDUCER_RECEIPT_SCHEMA,
			source_sha256: archive.hash,
			status: "failure",
			uncertain: false,
			evidence: [{ kind: "failure", quote: "ERROR broken target" }],
		});
		const variants = [
			`diagnostic { return 1; } and {"k": 1} then ${raw}`,
			`saw {"k": 1} but the receipt is:\n${raw}`,
		];
		for (const variant of variants) {
			const checked = validateReceipt(variant, archive, body, true);
			expect(checked.ok).toBe(true);
		}
	});

	it("does not truncate a receipt quoting a literal <think> inside the body", async () => {
		const signal = "ERROR <think>literal quote";
		const body = `${signal}\n${"diagnostic line\n".repeat(400)}`;
		const archive = await archiveBody(await storeRoot(), body);
		const raw = JSON.stringify({
			schema: REDUCER_RECEIPT_SCHEMA,
			source_sha256: archive.hash,
			status: "failure",
			uncertain: false,
			evidence: [{ kind: "failure", quote: signal }],
		});
		const checked = validateReceipt(`<think>leading plan</think>\n${raw}`, archive, body, true);
		expect(checked.ok).toBe(true);
	});

	it("accepts think-wrapped, fenced, and prose-wrapped receipts", async () => {
		const body = `ERROR broken target\n${"diagnostic line\n".repeat(400)}`;
		const archive = await archiveBody(await storeRoot(), body);
		const raw = JSON.stringify({
			schema: REDUCER_RECEIPT_SCHEMA,
			source_sha256: archive.hash,
			status: "failure",
			uncertain: false,
			evidence: [{ kind: "failure", quote: "ERROR broken target" }],
		});
		const variants = [
			`<think>reasoning with { braces }</think>\n${raw}`,
			`\`\`\`json\n${raw}\n\`\`\``,
			`<think>plan</think>\n\`\`\`json\n${raw}\n\`\`\``,
			`Here is the result:\n${raw}\nDone.`,
		];
		for (const variant of variants) {
			const checked = validateReceipt(variant, archive, body, true);
			expect(checked.ok).toBe(true);
		}
	});

	it("reports extraction telemetry without echoing rejected model output", async () => {
		const body = `ERROR broken target\n${"diagnostic line\n".repeat(400)}`;
		const archive = await archiveBody(await storeRoot(), body);
		const checked = validateReceipt("<think>private reasoning text</think>not json", archive, body, true);
		expect(checked.ok).toBe(false);
		if (checked.ok) return;
		expect(checked.reason).toBe("invalid-json");
		expect(checked.jsonDiagnostic).toEqual({
			rawChars: "<think>private reasoning text</think>not json".length,
			strippedThink: true,
			strippedFence: false,
			extractedObject: false,
		});
		expect(JSON.stringify(checked)).not.toContain("private reasoning text");
	});

	it("accepts a fenced receipt from the reducer model end to end", async () => {
		const root = await storeRoot();
		const signal = "ERROR fenced failure";
		const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
		const completion: Complete = async (model, context) => {
			const input = contextInput(context);
			const raw = JSON.stringify({
				schema: REDUCER_RECEIPT_SCHEMA,
				source_sha256: sourceHash(input),
				status: "failure",
				uncertain: false,
				evidence: [{ kind: "failure", quote: signal }],
			});
			return {
				role: "assistant",
				content: [{ type: "text", text: `<think>check log</think>\n\`\`\`json\n${raw}\n\`\`\`` }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
		};
		const { context, manager, pi } = load(root, completion);
		const result = (await pi.emit("tool_result", bashEvent(body), context)) as {
			content: { type: string; text: string }[];
		};
		expect(result.content[0]?.text ?? "").toMatch(/^sol_pi_evidence_receipt_v1\n/u);
		expect(manager.customEntryData().some((entry) => entry.kind === "applied")).toBe(true);
	});
});
