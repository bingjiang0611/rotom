import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FauxProviderHandle, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { createPiCodingAgentHarness, type PiCodingAgentHarnessOptions } from "../src/pi-harness.ts";
import { contentText } from "../src/pi-harness-lifecycle.ts";
import { defaultProductAgentDir } from "../src/product-runtime.ts";

type PiAI = typeof import("@earendil-works/pi-ai");
type RuntimeFactory = NonNullable<PiCodingAgentHarnessOptions["modelRuntimeFactory"]>;

// Distinct provider identities, same local model id. Responses are scripted; target
// request encoding and the session/compaction/recall lifecycle use the tested product.
const routes = [
	{ api: "qoder", images: true, reasoning: true, window: 64_000 },
	{ api: "openai-codex-responses", images: true, reasoning: true, window: 72_000 },
	{ api: "google-interactions", images: true, reasoning: true, window: 128_000 },
	{ api: "openai-completions", images: false, reasoning: false, window: 48_000 },
] as const;
type Route = typeof routes[number];
const pairs = routes.flatMap(from => routes.filter(to => to !== from).map(to => ({ from, to })));
const selection = (r: Route) => ({ provider: "cm-" + r.api, id: "controlled" });
const moduleUrl = (dir: string, name: string) => pathToFileURL(join(dir, name)).href;
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const signature = "SOURCE_PRIVATE_SIGNATURE";
const contract = "Exporter rule: never replay a completed batch.";

afterEach(() => vi.unstubAllGlobals());

async function fixture(from: Route, to: Route, configure: (
	ai: PiAI, source: FauxProviderHandle, target: FauxProviderHandle, dist: string, register: (route: Route) => FauxProviderHandle,
) => void) {
	vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network disabled"); }));
	const dir = defaultProductAgentDir();
	const pi = join(dir, "runtime/pi/node_modules/@earendil-works/pi-coding-agent");
	const pkg = JSON.parse(await readFile(join(pi, "package.json"), "utf8"));
	const factory: RuntimeFactory = async ({ product, configDir }) => {
		const dist = join(product.verified.packageRoot, "../pi-ai/dist");
		const ai: PiAI = await import(moduleUrl(dist, "index.js"));
		const runtime = await product.runtime.ModelRuntime.create({
			authPath: join(configDir, "auth.json"), modelsPath: null, refreshOnCreate: false,
		});
		const register = (r: Route) => {
			const { provider, id } = selection(r);
			const handle = ai.fauxProvider({ provider, models: [{
				id, contextWindow: r.window, input: r.images ? ["text", "image"] : ["text"],
				reasoning: r.reasoning, maxTokens: 2048,
			}] });
			runtime.registerNativeProvider(handle.provider);
			return handle;
		};
		configure(ai, register(from), register(to), dist, register);
		return runtime;
	};
	return {
		model: selection(from), piExecutable: join(pi, pkg.bin.pi), productAgentDir: dir,
		thinkingLevel: from.reasoning ? "high" : "off",
		tools: ["cm_sample", "context_recall"],
		inlineExtensions: [pi => pi.registerTool({
			name: "cm_sample", label: "Probe", description: "Read the isolated fixture",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			async execute() {
				return { content: [
					{ type: "text" as const, text: "stored-value-19" },
					...(from.images ? [{ type: "image" as const, mimeType: "image/png", data: image }] : []),
				], details: {} };
			},
		})],
		modelRuntimeFactory: factory,
		environment: {
			ROTOM_QODER: "0", ROTOM_EVIDENCE_REDUCER: "0", ROTOM_OBSERVABILITY: "0",
			ROTOM_CONTEXT_LAYERS: "1", PI_CODING_AGENT_DIR: undefined,
		},
		async setupWorkspace({ configDir }) {
			process.env.PI_CODING_AGENT_DIR = configDir;
			await writeFile(join(configDir, "settings.json"), JSON.stringify({
				retry: { enabled: false }, compaction: { reserveTokens: 8_000, keepRecentTokens: 1 },
			}));
		},
	} satisfies PiCodingAgentHarnessOptions;
}

type Item = {
	role?: string; type?: string; name?: string; call_id?: string; id?: string; tool_call_id?: string;
	tool_calls?: { id: string; function: { name: string } }[];
};

// Exercise the target's outbound conversion on the actual pre-send transcript.
// No request is sent to the vendor. The two stream adapters stop at onPayload.
async function encode(dist: string, route: Route, target: Model<string>, ctx: TranscriptContext): Promise<Item[]> {
	const model = { ...target, api: route.api, baseUrl: "https://example.invalid" };
	if (route.api === "qoder") {
		const { buildQoderPayload } = await import(moduleUrl(defaultProductAgentDir(), "extensions/qoder/messages.mjs"));
		return buildQoderPayload(model, ctx).messages;
	}
	if (route.api === "openai-codex-responses") {
		const { convertResponsesMessages } = await import(moduleUrl(dist, "api/openai-responses-shared.js"));
		return convertResponsesMessages(model, ctx, new Set([model.provider]));
	}
	const { streamSimple } = await import(moduleUrl(dist, "api/" + route.api + ".js"));
	let items: Item[] | undefined;
	await streamSimple(model, ctx, {
		apiKey: "offline", headers: { Authorization: "Bearer fixture" },
		onPayload(payload: { input?: Item[]; messages?: Item[] }) {
			items = payload.input ?? payload.messages;
			throw new Error("stop before transport");
		},
	}).result();
	if (!items) throw new Error("No outgoing messages were encoded");
	return items;
}

it.each(pairs)("$from.api → $to.api drops private replay state and keeps paired results", async ({ from, to }) => {
	const id = from.api === "openai-codex-responses" ? "call_x|fc_9" : "call_x";
	let wire: Item[] = [];
	const options = await fixture(from, to, (ai, source, target, dist) => {
		source.setResponses([
			ai.fauxAssistantMessage([
				{ type: "thinking", thinking: "SECRET_TRACE", thinkingSignature: signature },
				{ ...ai.fauxToolCall("cm_sample", {}, { id }), thoughtSignature: signature },
			], { stopReason: "toolUse" }),
			ai.fauxAssistantMessage("ready"),
		]);
		target.setResponses([async (ctx, _o, _state, model) => {
			wire = await encode(dist, to, model, ctx);
			return ai.fauxAssistantMessage("done");
		}]);
	});
	const harness = createPiCodingAgentHarness({
		...options,
		async continuePrompt({ session, stepIndex }) {
			if (stepIndex === 0) {
				const model = session.modelRuntime.getModel(selection(to).provider, "controlled")!;
				await session.setModel(model, { thinkingLevel: to.reasoning ? "high" : "off" });
				expect(session.getContextUsage()?.contextWindow).toBe(to.window);
				expect(session.thinkingLevel).toBe(to.reasoning ? "high" : "off");
			}
			return undefined;
		},
		output({ session }) {
			const branch = session.sessionManager.getBranch();
			const original = branch.find(e => e.type === "message" && e.message.role === "assistant");
			expect(JSON.stringify(original)).toContain(signature);
			expect(branch.filter(e => e.type === "message" && e.message.role === "toolResult")).toHaveLength(1);
			return "checked";
		},
	});
	await harness.run([{ type: "prompt", content: contract }, { type: "prompt", content: "inspect" }], { artifacts: {}, setArtifact() {} });
	const body = JSON.stringify(wire);
	expect(body).toContain("stored-value-19");
	expect(body).toContain(contract);
	expect(body).not.toContain(signature);
	expect(body).not.toContain("SECRET_TRACE");
	expect(body.includes(image)).toBe(from.images && to.images);
	if (from.images && !to.images) expect(body).toContain("model does not support images");
	const calls = wire.flatMap(m => m.type === "function_call" ? [m.call_id ?? m.id] :
		m.tool_calls?.map(t => t.id) ?? []);
	const results = wire.flatMap(m => m.type === "function_result" || m.type === "function_call_output" ? [m.call_id] :
		m.role === "tool" ? [m.tool_call_id] : []);
	expect(calls).toEqual([expect.any(String)]);
	expect(results).toEqual(calls);
	expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("discards a prior provider's receipt when the new model has a smaller window", async () => {
	const from = routes[2], to = routes[3];
	let previous!: ReturnType<PiAI["fauxAssistantMessage"]>;
	const options = await fixture(from, to, (ai, source, target) => {
		source.setResponses([ai.fauxAssistantMessage("ready")]);
		const message = ai.fauxAssistantMessage("prior usage");
		// Synthetic persisted receipt above the destination threshold, although
		// its current replayable content is only a few short messages.
		previous = {
			...message, model: source.getModel().id, provider: source.provider.id, api: source.api,
			usage: { ...message.usage, input: 81_000, totalTokens: 81_000 },
		};
		target.setResponses([ai.fauxAssistantMessage("done")]);
	});
	const harness = createPiCodingAgentHarness({
		...options,
		async continuePrompt({ session, stepIndex }) {
			if (!stepIndex) {
				session.sessionManager.appendMessage(previous);
				expect(session.getContextUsage()?.tokens).toBe(81_000);
				await session.setModel(session.modelRuntime.getModel(selection(to).provider, "controlled")!);
				const usage = session.getContextUsage()!;
				expect(usage.contextWindow).toBe(to.window);
				expect(usage.tokens).toBeGreaterThan(0);
				expect(usage.tokens).toBeLessThan(to.window - 8_000);
			}
			return undefined;
		},
		output({ session }) {
			return session.sessionManager.getBranch().filter(e => e.type === "compaction").length;
		},
	});
	const result = await harness.run([{ type: "prompt", content: contract }, { type: "prompt", content: "continue" }],
		{ artifacts: {}, setArtifact() {} });
	expect(result.output).toBe(0);
});

it("cancels an in-flight checkpoint and compacts the actual history for the narrower model", async () => {
	const from = routes[2], to = routes[1];
	const release = Promise.withResolvers<void>();
	const pending: AbortSignal[] = [];
	let newSummaries = 0;
	const options = await fixture(from, to, (ai, source, target) => {
		source.setResponses([
			ai.fauxAssistantMessage("old progress"), ai.fauxAssistantMessage("current progress"),
			...Array.from({ length: 2 }, () => async (_ctx: TranscriptContext, opt?: { signal?: AbortSignal }) => {
				pending.push(opt!.signal!);
				await release.promise;
				return ai.fauxAssistantMessage("## Goal\nObsolete checkpoint");
			}),
		]);
		target.setResponses(Array.from({ length: 4 }, () => (ctx: TranscriptContext) => {
			if (ai.getCurrentTools(ctx.messages).length) return ai.fauxAssistantMessage("new work");
			newSummaries++;
			return ai.fauxAssistantMessage("## Goal\nNew verified checkpoint");
		}));
	});
	const harness = createPiCodingAgentHarness({
		...options,
		async continuePrompt({ session, stepIndex }) {
			if (stepIndex === 1) {
				await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
				expect(pending.every(s => !s.aborted)).toBe(true);
				await session.setModel(session.modelRuntime.getModel(selection(to).provider, "controlled")!);
				expect(pending.every(s => s.aborted)).toBe(true);
				release.resolve();
			}
			return undefined;
		},
		output({ session }) {
			const entries = session.sessionManager.getBranch();
			const checkpoints = entries.filter(e => e.type === "compaction");
			expect(checkpoints).toHaveLength(1);
			expect(checkpoints[0].summary).toContain("New verified checkpoint");
			expect(checkpoints[0].summary).not.toContain("Obsolete checkpoint");
			expect(session.getLastAssistantText()).toBe("new work");
			return newSummaries;
		},
	});
	try {
		const result = await harness.run([
			{ type: "prompt", content: "a".repeat(204_000) },
			{ type: "prompt", content: "b".repeat(204_000) },
			{ type: "prompt", content: "resume" },
		], { artifacts: {}, setArtifact() {} });
		expect(result.output).toBeGreaterThan(0);
	} finally {
		release.resolve();
	}
});

it("keeps original user addresses over three checkpoints and a round trip across providers", async () => {
	const cycle = [routes[0], routes[1], routes[2], routes[0]];
	const prompts = [contract, "Correction: read only.", "Where are we?", "Verify before acting."];
	const recalled: string[] = [];
	const options = await fixture(cycle[0], cycle[1], (ai, first, second, _dist, register) => {
		const third = register(cycle[2]);
		const respond = (ctx: TranscriptContext) => {
			if (!ai.getCurrentTools(ctx.messages).length) {
				return ai.fauxAssistantMessage("## Goal\nVerify the original instruction.");
			}
			const last = ctx.messages.at(-1);
			if (last?.role === "toolResult") {
				recalled.push(contentText(last.content));
				return ai.fauxAssistantMessage("checked");
			}
			// Only the model-visible transcript can supply an address. The source
			// ID captured by the harness below is used only for verification.
			const visible = ctx.messages.filter(m => m.role === "user").map(m => contentText(m.content)).join("\n");
			const address = visible.split("\n").find(line => line.includes(contract))?.match(/@[\w-]+/u)?.[0];
			if (!address) return ai.fauxAssistantMessage("No accessible source.");
			return ai.fauxAssistantMessage(ai.fauxToolCall("context_recall", { ref: address }), { stopReason: "toolUse" });
		};
		for (const provider of [first, second, third]) provider.setResponses(Array(12).fill(respond));
	});
	const harness = createPiCodingAgentHarness({
		...options,
		async continuePrompt({ session, stepIndex }) {
			if (stepIndex < 3) {
				await session.compact();
				await session.setModel(session.modelRuntime.getModel(selection(cycle[stepIndex + 1]).provider, "controlled")!);
			}
			return undefined;
		},
		output({ session }) {
			const entries = session.sessionManager.getBranch();
			const original = entries.find(e => e.type === "message" && e.message.role === "user")!;
			const checkpoints = entries.filter(e => e.type === "compaction");
			expect(checkpoints).toHaveLength(3);
			for (const checkpoint of checkpoints) {
				expect(entries.findIndex(e => e.id === checkpoint.firstKeptEntryId)).toBeGreaterThan(entries.indexOf(original));
				expect(checkpoint.summary).toContain("@" + original.id);
			}
			for (const checkpoint of checkpoints.slice(1)) expect(checkpoint.summary).toContain(prompts[1]);
			expect(recalled).toHaveLength(3);
			for (const text of recalled) {
				expect(text).toContain("@" + original.id);
				expect(text).toContain(contract);
			}
			return true;
		},
	});
	await harness.run(prompts.map(content => ({ type: "prompt" as const, content })), { artifacts: {}, setArtifact() {} });
});

it("rechecks recall capability and a later user edit before projecting a saved handoff", async () => {
	const from = routes[1], to = routes[0];
	let address = "";
	const received: string[] = [];
	const options = await fixture(from, to, (ai, source, target) => {
		const respond = (ctx: TranscriptContext) => {
			if (!ai.getCurrentTools(ctx.messages).length) return ai.fauxAssistantMessage("## Goal\nInspect.");
			received.push(ctx.messages.filter(m => m.role === "user").map(m => contentText(m.content)).join("\n"));
			return ai.fauxAssistantMessage("Ready.");
		};
		source.setResponses(Array(6).fill(respond));
		target.setResponses(Array(6).fill(respond));
	});
	const harness = createPiCodingAgentHarness({
		...options,
		async continuePrompt({ session, stepIndex }) {
			if (stepIndex === 0) {
				const original = session.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user")!;
				address = "@" + original.id;
				const checkpoint = await session.compact();
				expect(checkpoint.summary).toContain(address);
				session.setActiveToolsByName(["cm_sample"]);
				await session.setModel(session.modelRuntime.getModel(selection(to).provider, "controlled")!);
			}
			if (stepIndex === 1) {
				session.sessionManager.appendContextEdit(address.slice(1), null);
				session.setActiveToolsByName(["cm_sample", "context_recall"]);
				await session.setModel(session.modelRuntime.getModel(selection(from).provider, "controlled")!);
			}
			return undefined;
		},
		output({ session }) {
			const saved = session.sessionManager.getBranch().find(e => e.type === "compaction");
			expect(saved?.summary).toContain(address);
			expect(saved?.summary).toContain(contract);
			return "checked";
		},
	});
	await harness.run([contract, "Review this.", "Anything else?"].map(content => ({ type: "prompt" as const, content })),
		{ artifacts: {}, setArtifact() {} });
	expect(received).toHaveLength(3);
	expect(received[1]).toContain(contract);
	expect(received[1]).not.toContain(address);
	expect(received[2]).not.toContain(contract);
	expect(received[2]).not.toContain(address);
});
