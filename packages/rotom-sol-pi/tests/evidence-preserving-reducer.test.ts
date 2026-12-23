/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */

import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionContext, type ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createEvidencePreservingReducerExtension,
	DIAGNOSTIC_COMMAND,
	loadReducerConfig,
	REDUCER_RECEIPT_SCHEMA,
} from "../src/sol-pi/extensions/evidence-preserving-reducer/index.ts";
import { archiveBody } from "../src/sol-pi/extensions/evidence-preserving-reducer/archive.ts";
import {
	callReducer,
	type CompatComplete,
} from "../src/sol-pi/extensions/evidence-preserving-reducer/provider.ts";
import { runtimeRoot } from "../src/sol-pi/runtime-paths.ts";
import { FakePi, FakeSessionManager, fakeContext } from "./helpers.ts";
import {
	ACTIVE_MODEL,
	bashEvent,
	contextInput,
	failureReceipt,
	fusedEvent,
	loadReducerTest as load,
	modelComplete,
	REDUCER_MODEL,
	sourceHash,
	useCleanupPaths,
	type CapturedCall,
} from "./evidence-preserving-reducer-helpers.ts";

const { cleanupPaths, storeRoot, cleanup } = useCleanupPaths();

afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

describe("evidence-preserving reducer", () => {
	it("reduces and preserves evidence for an in-memory session", async () => {
		const sessionManager = SessionManager.inMemory();
		const signal = "ERROR in-memory worker failed";
		const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
		const { context, pi } = load("", modelComplete(body, (input) => ({
			schema: REDUCER_RECEIPT_SCHEMA,
			source_sha256: sourceHash(input),
			status: "failure",
			uncertain: false,
			evidence: [{ kind: "failure", quote: signal }],
		})), ACTIVE_MODEL, { sessionManager });
		cleanupPaths.push(runtimeRoot(context));
		const result = (await pi.emit("tool_result", bashEvent(body), context)) as {
			content: { type: string; text: string }[];
		};
		const receipt = result.content[0]!.text;
		expect(receipt).toContain("sol_pi_evidence_receipt_v1");
		const sourcePath = receipt.match(/^source_artifact=(.+)$/mu)?.[1];
		expect(sourcePath).toBeTruthy();
		expect(await readFile(sourcePath!, "utf8")).toBe(body);
		expect(relative(runtimeRoot(context), sourcePath!)).not.toMatch(/^\.\./u);
		expect(sessionManager.getSessionFile()).toBeUndefined();
	});

	it("registers without an extension-specific credential", () => {
		const pi = new FakePi();
		expect(() => createEvidencePreservingReducerExtension()(pi.asExtensionApi())).not.toThrow();
		expect(pi.handlers.get("tool_result")).toHaveLength(1);
	});

	it("keeps the SoL-Pi identifiers that are written to disk", async () => {
		const root = await storeRoot();
		const signal = "ERROR test target failed";
		const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
		const { context, manager, pi } = load(
			root,
			modelComplete(body, (input) => ({
				schema: REDUCER_RECEIPT_SCHEMA,
				source_sha256: sourceHash(input),
				status: "failure",
				uncertain: false,
				evidence: [{ kind: "failure", quote: signal }],
			})),
		);

		const result = (await pi.emit("tool_result", bashEvent(body), context)) as {
			content: { type: string; text: string }[];
			details: Record<string, unknown>;
		};

		expect(result.content[0]?.text ?? "").toMatch(/^sol_pi_evidence_receipt_v1\n/u);
		expect(REDUCER_RECEIPT_SCHEMA).toBe("sol-pi-evidence-receipt/1");
		expect(Object.keys(result.details)).toContain("evidencePreservingReducer");
		expect(manager.entries.map((entry) => entry.type === "custom" && entry.customType)).toContain(
			"sol-pi-evidence-preserving-reducer-v1",
		);
		expect(
			manager.customEntryData().every((entry) => entry.schema === "sol-pi-evidence-preserving-reducer/1"),
		).toBe(true);
	});

	it("keeps the diagnostic command trigger generic", () => {
		expect(DIAGNOSTIC_COMMAND.test("pytest -q")).toBe(true);
		expect(DIAGNOSTIC_COMMAND.test("lake build")).toBe(true);
		expect(DIAGNOSTIC_COMMAND.test("cargo test --all")).toBe(true);
		expect(DIAGNOSTIC_COMMAND.test("rg test src")).toBe(false);
	});

	it.each([
		"vitest run",
		"npx vitest run tests/foo.test.ts",
		"tsc --noEmit",
		"node --test test/unit.test.mjs",
		"xcodebuild -scheme App test",
		"swift test",
		"cargo check",
		"cargo clippy --all-targets",
		"eslint src",
		"biome check .",
		"jest --runInBand",
		"go test ./...",
		"./mvnw test",
		"gradle test",
		"npm run check",
		"npm run test",
		"npm run build",
		"npm run typecheck",
		"pnpm run typecheck",
	])("recognizes real repo diagnostic command %s", (command) => {
		expect(DIAGNOSTIC_COMMAND.test(command)).toBe(true);
	});

	it("rejects unrelated commands", () => {
		for (const command of ["git status", "ls -la", "cat package.json", "echo ok"]) {
			expect(DIAGNOSTIC_COMMAND.test(command)).toBe(false);
		}
	});

	it("loads a configured reducer provider/model route", async () => {
		const root = await storeRoot();
		const config = loadReducerConfig(root, {
			reducerProvider: "test-provider",
			reducerModel: "test-reducer-model",
		});

		expect(config.reducerProvider).toBe("test-provider");
		expect(config.reducerModel).toBe("test-reducer-model");
		expect(config.maxOutputTokens).toBe(8_192);
	});

	it("requests up to 8_192 output tokens when the reducer model supports it", async () => {
		const root = await storeRoot();
		const thinkingReducerModel = { ...REDUCER_MODEL, maxTokens: 16_384 };
		const signal = "ERROR thinking reducer check";
		const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
		let call: CapturedCall | undefined;
		const complete = modelComplete(body, failureReceipt(signal), "stop", (value) => {
			call = value;
		});
		const { context, pi } = load(root, complete, ACTIVE_MODEL, {
			modelRegistry: {
				find: (provider: string, modelId: string) =>
					provider === REDUCER_MODEL.provider && modelId === REDUCER_MODEL.id ? thinkingReducerModel : undefined,
				complete,
			} as unknown as ExtensionContext["modelRegistry"],
		});

		const result = (await pi.emit("tool_result", bashEvent(body), context)) as {
			content: { type: string; text: string }[];
		};
		expect(result.content[0]?.text).toContain("sol_pi_evidence_receipt_v1");
		expect(call?.options).toMatchObject({ cacheRetention: "none", maxTokens: 8_192, timeoutMs: 90_000 });
	});

	it("uses the Luna reducer model and accepts only verified exact quotes", async () => {
		vi.useFakeTimers();
		const root = await storeRoot();
		const fatal = "E   AssertionError: expected 4 but received 5";
		const body = ["pytest session starts", fatal, "FAILED tests/test_math.py::test_addition", ".".repeat(6000)].join(
			"\n",
		);
		let call: CapturedCall | undefined;
		const notify = vi.fn();
		const setStatus = vi.fn();
		const { context, manager, pi } = load(
			root,
			modelComplete(
				body,
				(input) => ({
					schema: REDUCER_RECEIPT_SCHEMA,
					source_sha256: sourceHash(input),
					status: "failure",
					uncertain: false,
					evidence: [
						{ kind: "failure", quote: fatal },
						{ kind: "target", quote: "FAILED tests/test_math.py::test_addition" },
					],
				}),
				"stop",
				(value) => {
					call = value;
				},
			),
			ACTIVE_MODEL,
			{ mode: "tui", hasUI: true, ui: { notify, setStatus } as never },
		);

		const result = (await pi.emit("tool_result", bashEvent(body), context)) as {
			content: { type: string; text: string }[];
		};

		expect(call?.model).toBe(REDUCER_MODEL);
		expect(call?.context.systemPrompt).toContain("lossless test/build output reducer");
		expect(contextInput(call!.context)).toContain("<untrusted_log>");
		expect(call?.options).toMatchObject({ cacheRetention: "none", maxTokens: 4_096, timeoutMs: 90_000 });
		expect(call?.options.signal).toBeInstanceOf(AbortSignal);
		const receipt = result.content[0]?.text ?? "";
		expect(receipt).toMatch(/status=failure/u);
		expect(receipt).toMatch(/line=2/u);
		expect(receipt).toContain(`reducer_provider=${REDUCER_MODEL.provider}`);
		expect(receipt).toContain(`reducer_model=${REDUCER_MODEL.id}`);
		expect(receipt).toMatch(/authority=Sol retains diagnosis/u);
		expect(Buffer.byteLength(receipt)).toBeLessThan(Buffer.byteLength(body));

		const events = manager.customEntryData();
		const candidate = events.find((entry) => entry.kind === "candidate");
		expect(candidate).toBeTruthy();
		const sourcePath = String(candidate?.sourcePath);
		const localSourcePath = relative(join(runtimeRoot(context), "evidence-preserving-reducer"), sourcePath);
		expect(localSourcePath.length > 0 && !localSourcePath.startsWith("..") && !isAbsolute(localSourcePath)).toBe(true);
		expect(await readFile(sourcePath, "utf8")).toBe(body);
		// Windows filesystems do not map POSIX permission bits onto stat().mode.
		if (process.platform !== "win32") expect((await stat(sourcePath)).mode & 0o777).toBe(0o600);
		expect(events.filter((entry) => entry.kind === "applied")).toHaveLength(1);
		// The reducer spend is recorded once as a Pi usage entry, attributed to the reducer model.
		expect(manager.usageEntries()).toEqual([
			expect.objectContaining({
				kind: "sol_pi_reducer",
				provider: REDUCER_MODEL.provider,
				model: REDUCER_MODEL.id,
				usage: expect.objectContaining({ output: 90, totalTokens: Math.ceil(body.length / 4) + 90 }),
			}),
		]);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0]?.[0]).toMatch(
			/^⚡ SoL-Pi · Luna Delegating\nMoney saved · .+ removed from future prompts$/u,
		);
	});

	it("uses Pi-resolved authentication on a fork-shaped model registry", async () => {
		const root = await storeRoot();
		const config = loadReducerConfig(join(root, "session-runtime"));
		const body = `ERROR fork compatibility\n${"diagnostic\n".repeat(400)}`;
		const archive = await archiveBody(config.storeRoot, body);
		let call: CapturedCall | undefined;
		const completion = modelComplete(
			body,
			(input) => ({
				schema: REDUCER_RECEIPT_SCHEMA,
				source_sha256: sourceHash(input),
				status: "failure",
				uncertain: false,
				evidence: [{ kind: "failure", quote: "ERROR fork compatibility" }],
			}),
			"stop",
			(value) => {
				call = value;
			},
		) as CompatComplete;
		let authModel: Model<string> | undefined;
		const context = fakeContext(new FakeSessionManager([], "fork-session", root), {
			model: ACTIVE_MODEL,
			modelRegistry: {
				find: (provider: string, modelId: string) =>
					provider === REDUCER_MODEL.provider && modelId === REDUCER_MODEL.id ? REDUCER_MODEL : undefined,
				getApiKeyAndHeaders: async (model: Model<string>) => {
					authModel = model;
					return {
						ok: true,
						apiKey: "fork-test-key",
						headers: { "x-test-header": "fork" },
						env: { TEST_REGION: "test" },
						baseUrl: "https://fork.example.invalid/v1",
					};
				},
			} as unknown as ExtensionContext["modelRegistry"],
		});

		const result = await callReducer(config, "pytest -q", true, archive, body, context, completion);

		expect(result.ok).toBe(true);
		expect(authModel).toBe(REDUCER_MODEL);
		expect(call?.model.baseUrl).toBe("https://fork.example.invalid/v1");
		expect(call?.options).toMatchObject({
			apiKey: "fork-test-key",
			headers: { "x-test-header": "fork" },
			env: { TEST_REGION: "test" },
		});
	});

	it.each([false, true])(
		"reduces fused command output while preserving the mutation confirmation (failed=%s)",
		async (failed) => {
			const root = await storeRoot();
			const signal = failed ? "ERROR test target failed" : "PASS test target completed";
			const body = `${signal}\n${"diagnostic output\n".repeat(400)}`;
			const { context, manager, pi } = load(
				root,
				modelComplete(body, (input) => ({
					schema: REDUCER_RECEIPT_SCHEMA,
					source_sha256: sourceHash(input),
					status: failed ? "failure" : "success",
					uncertain: false,
					evidence: [{ kind: failed ? "failure" : "summary", quote: signal }],
				})),
			);

			const result = (await pi.emit("tool_result", fusedEvent(body, failed), context)) as {
				content: Array<{ type: string; text?: string }>;
				details: Record<string, unknown>;
				isError: boolean;
			};

			const projected = result.content.map((content) => content.text ?? "").join("\n");
			expect(projected).toMatch(/Successfully wrote 12 bytes to target\.ts/u);
			expect(projected).toMatch(failed ? /\[then_run:failed\]/u : /\[then_run:succeeded\]/u);
			expect(projected).toMatch(/sol_pi_evidence_receipt_v1/u);
			expect(projected).not.toContain("diagnostic output");
			expect(result.isError).toBe(failed);
			expect(result.details.patch).toBe("test patch");
			const candidate = manager.customEntryData().find((entry) => entry.kind === "candidate");
			expect(await readFile(String(candidate?.sourcePath), "utf8")).toBe(body);
		},
	);

	it("leaves a nested tool call untouched without archiving, journaling, or calling the model", async () => {
		const root = await storeRoot();
		let calls = 0;
		const { context, manager, pi } = load(root, async () => {
			calls++;
			throw new Error("unexpected model call");
		});
		const body = `ERROR nested failure\n${"diagnostic output\n".repeat(400)}`;
		const structuredContent = { output: body, truncated: false, exit_code: 2, wall_time_seconds: 0.1 };

		const bash = bashEvent(body, {
			toolCallId: "codemode-1/1",
			parentToolCallId: "codemode-1",
			structuredContent,
		} as Partial<ToolResultEvent>);
		const fused = { ...fusedEvent(body, true), toolCallId: "codemode-1/2", parentToolCallId: "codemode-1" };

		expect(await pi.emit("tool_result", bash, context)).toBeUndefined();
		expect(await pi.emit("tool_result", fused, context)).toBeUndefined();
		expect(calls).toBe(0);
		expect(manager.customEntryData()).toEqual([]);
	});

	it("never treats the codemode tool's own result as a candidate", async () => {
		const root = await storeRoot();
		let calls = 0;
		const { context, manager, pi } = load(root, async () => {
			calls++;
			throw new Error("unexpected model call");
		});
		const body = `ERROR script failure\n${"diagnostic output\n".repeat(400)}`;
		const event = bashEvent(body, {
			toolName: "codemode",
			toolCallId: "codemode-1",
			input: { code: "return await tools.bash({ command: 'pytest -q' });", command: "pytest -q" },
		} as Partial<ToolResultEvent>);

		expect(await pi.emit("tool_result", event, context)).toBeUndefined();
		expect(await pi.emit("tool_result", { ...event, isError: false }, context)).toBeUndefined();
		expect(calls).toBe(0);
		expect(manager.customEntryData()).toEqual([]);
	});
});
