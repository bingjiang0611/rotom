import type { StopReason } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { handleBillingResponse } from "../src/core/billing.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import { FooterComponent, formatCwdForFooter } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type AssistantUsage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: { total: number };
};

function createSession(options: {
	sessionName: string;
	modelId?: string;
	provider?: string;
	reasoning?: boolean;
	thinkingLevel?: string;
	usage?: AssistantUsage;
	durationMs?: number;
	stopReason?: StopReason;
	branchUsage?: AssistantUsage;
	compactionUsage?: AssistantUsage;
	toolUsage?: AssistantUsage;
	usingSubscription?: boolean;
	routedModel?: { model: { id: string }; thinkingLevel?: string };
	customEntries?: Array<Record<string, unknown>>;
	sessionId?: string;
}): AgentSession {
	const usage = options.usage;
	const entries: Array<Record<string, unknown>> = [];

	if (usage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				usage,
				durationMs: options.durationMs,
				stopReason: options.stopReason ?? "stop",
			},
		});
	}

	if (options.branchUsage !== undefined) {
		entries.push({
			type: "branch_summary",
			usage: options.branchUsage,
		});
	}

	if (options.compactionUsage !== undefined) {
		entries.push({
			type: "compaction",
			usage: options.compactionUsage,
		});
	}

	if (options.toolUsage !== undefined) {
		entries.push({
			type: "message",
			message: {
				role: "toolResult",
				usage: options.toolUsage,
			},
		});
	}

	entries.push(...(options.customEntries ?? []));

	const model = {
		api: options.provider === "radius" ? "pi-messages" : "test",
		id: options.modelId ?? "test-model",
		provider: options.provider ?? "test",
		contextWindow: 200_000,
		reasoning: options.reasoning ?? false,
	};
	const session = {
		state: {
			model,
			thinkingLevel: options.thinkingLevel ?? "off",
		},
		sessionManager: {
			getEntries: () => entries,
			getEntryCount: () => entries.length,
			getSessionId: () => options.sessionId ?? "test-session",
			getLeafId: () => null,
			getSessionName: () => options.sessionName,
			getCwd: () => "/tmp/project",
		},
		getContextUsage: () => ({ contextWindow: 200_000, percent: 12.3 }),
		routedModel: options.routedModel,
		modelRuntime: {
			isUsingSubscription: () => options.usingSubscription ?? false,
		},
	};

	return session as unknown as AgentSession;
}

function createFooterData(providerCount: number): ReadonlyFooterDataProvider {
	const provider = {
		getGitBranch: () => "main",
		getExtensionStatuses: () => new Map<string, string>(),
		getAvailableProviderCount: () => providerCount,
		onBranchChange: (callback: () => void) => {
			void callback;
			return () => {};
		},
	};

	return provider;
}

describe("formatCwdForFooter", () => {
	it("does not abbreviate sibling paths that share the home prefix", () => {
		expect(formatCwdForFooter("/home/user2", "/home/user")).toBe("/home/user2");
	});

	it("abbreviates the home directory and descendants", () => {
		expect(formatCwdForFooter("/home/user", "/home/user")).toBe("~");
		expect(formatCwdForFooter("/home/user/project", "/home/user")).toBe("~/project");
	});
});

describe("FooterComponent width handling", () => {
	beforeAll(() => {
		initTheme(undefined, false);
	});

	it("keeps all lines within width for wide session names", () => {
		const width = 93;
		const session = createSession({ sessionName: "한글".repeat(30) });
		const footer = new FooterComponent(session, createFooterData(1));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps stats line within width for wide model and provider names", () => {
		const width = 60;
		const session = createSession({
			sessionName: "",
			modelId: "模".repeat(30),
			provider: "공급자",
			reasoning: true,
			thinkingLevel: "high",
			usage: {
				input: 12_345,
				output: 6_789,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(2));

		const lines = footer.render(width);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it.each(["stop", "length", "toolUse"] as const)("shows latest request throughput for %s", (stopReason) => {
		const usage = { input: 100, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
		const session = createSession({
			sessionName: "",
			provider: "qoder",
			usage,
			durationMs: 1000,
			customEntries: [
				{ type: "message", message: { role: "assistant", usage, durationMs: 3000, stopReason } },
				{ type: "message", message: { role: "toolResult", usage, durationMs: 60_000 } },
			],
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(160)[1]);

		expect(stats).toContain("↓3.0k 333.3 t/s");
		for (const width of [20, 60, 93]) {
			for (const line of footer.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it.each([
		{ durationMs: undefined, stopReason: "stop", output: 100 },
		{ durationMs: 0, stopReason: "stop", output: 100 },
		{ durationMs: Number.NaN, stopReason: "stop", output: 100 },
		{ durationMs: Number.POSITIVE_INFINITY, stopReason: "stop", output: 100 },
		{ durationMs: 1000, stopReason: "stop", output: 0 },
		{ durationMs: 1000, stopReason: "stop", output: Number.NaN },
		{ durationMs: 1000, stopReason: "error", output: 100 },
		{ durationMs: 1000, stopReason: "aborted", output: 100 },
		{ durationMs: 1000, stopReason: "pending", output: 100 },
		{ durationMs: 1000, stopReason: "deferred", output: 100 },
	])("does not retain stale throughput for $stopReason / $durationMs / $output", (latest) => {
		const usage = { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
		const session = createSession({ sessionName: "", usage, durationMs: 1000 });
		const footer = new FooterComponent(session, createFooterData(1));
		expect(stripAnsi(footer.render(160)[1])).toContain("100.0 t/s");

		session.sessionManager.getEntries().push({
			type: "message",
			message: { role: "assistant", ...latest, usage: { ...usage, output: latest.output } },
		} as ReturnType<AgentSession["sessionManager"]["getEntries"]>[number]);
		expect(stripAnsi(footer.render(160)[1])).not.toContain("t/s");
	});

	it("clears throughput when switching to an unmeasured session", () => {
		const usage = { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
		const footer = new FooterComponent(
			createSession({ sessionName: "", usage, durationMs: 2000 }),
			createFooterData(1),
		);
		expect(stripAnsi(footer.render(160)[1])).toContain("50.0 t/s");
		footer.setSession(createSession({ sessionName: "", usage }));
		expect(stripAnsi(footer.render(160)[1])).not.toContain("t/s");
	});

	it("shows the physical model a virtual model routed to", () => {
		const session = createSession({
			sessionName: "",
			modelId: "auto",
			reasoning: true,
			thinkingLevel: "high",
			routedModel: { model: { id: "gpt-5.6-luna" }, thinkingLevel: "medium" },
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);

		expect(statsLine).toContain("auto \u2022 high \u2192 gpt-5.6-luna \u2022 medium");
	});

	it("includes summary and tool result usage in the total cost", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.5 },
			},
			branchUsage: {
				input: 20,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.25 },
			},
			compactionUsage: {
				input: 5,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.125 },
			},
			toolUsage: {
				input: 15,
				output: 3,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 0.375 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("$1.250");
	});

	it("updates cached usage totals after an entry is appended", () => {
		const usage = { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
		const session = createSession({ sessionName: "", usage });
		const footer = new FooterComponent(session, createFooterData(1));
		expect(stripAnsi(footer.render(120)[1])).toContain("$0.500");

		session.sessionManager.getEntries().push({ type: "message", message: { role: "assistant", usage } } as never);
		expect(stripAnsi(footer.render(120)[1])).toContain("$1.000");
	});

	it("shows the latest cache hit rate when cache usage is present", () => {
		const session = createSession({
			sessionName: "",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 50,
				cacheWrite: 50,
				cost: { total: 0.001 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		const statsLine = stripAnsi(footer.render(120)[1]);
		expect(statsLine).toContain("CH25.0%");
	});

	it("shows Qoder Credits instead of USD", () => {
		const session = createSession({
			sessionName: "",
			provider: "qoder",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 9.999 },
			},
			customEntries: [
				{
					type: "custom",
					customType: "qoder-credit-observation-v1",
					data: {
						version: 1,
						sessionId: "test-session",
						requestId: "request-1",
						modelId: "ultimate",
						status: "reported",
						outcome: "complete",
						credits: 1.23456,
						billable: true,
					},
				},
			],
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain("Cr1.235");
		expect(stats).not.toContain("$");
		expect(stats.trimEnd()).toMatch(/sid:test-session$/u);
	});

	it("shows only the known Qoder subtotal when another request is unknown", () => {
		const session = createSession({
			sessionName: "",
			provider: "qoder",
			customEntries: [
				{
					type: "custom",
					customType: "qoder-credit-observation-v1",
					data: {
						version: 1,
						sessionId: "test-session",
						requestId: "request-known",
						modelId: "ultimate",
						status: "reported",
						outcome: "complete",
						credits: 4.737,
						billable: true,
					},
				},
				{
					type: "custom",
					customType: "qoder-credit-observation-v1",
					data: {
						version: 1,
						sessionId: "test-session",
						requestId: "request-unknown",
						modelId: "ultimate",
						status: "unknown",
						outcome: "complete",
					},
				},
			],
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain("Cr4.737");
		expect(stats).not.toMatch(/Cr4\.737(?:\+\?| partial)/u);
	});

	it("keeps unknown Qoder metering explicit", () => {
		const session = createSession({
			sessionName: "",
			provider: "qoder",
			customEntries: [
				{
					type: "custom",
					customType: "qoder-credit-observation-v1",
					data: {
						version: 1,
						sessionId: "test-session",
						requestId: "request-1",
						modelId: "ultimate",
						status: "unknown",
						outcome: "complete",
					},
				},
			],
		});
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("Cr?");
	});

	it("marks Kimi Coding costs as subscription estimates", () => {
		const session = createSession({
			sessionName: "",
			provider: "kimi-coding",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$1.234 (sub)");
	});

	it("does not infer billing from Radius membership eligibility", () => {
		const session = createSession({ sessionName: "", provider: "radius" });
		Object.assign(session.state.model, { creditPool: "plan" });
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = () => stripAnsi(footer.render(120)[1]);
		expect(stats()).not.toMatch(/\((sub|payg)\)/);
		handleBillingResponse(session, session.state.model, { status: 200, headers: {} });
		expect(stats()).not.toMatch(/\((sub|payg)\)/);
	});

	it("clears the PAYG marker when the same Radius model switches to BYOK", () => {
		const session = createSession({ sessionName: "", provider: "radius" });
		const footer = new FooterComponent(session, createFooterData(1));
		const model = session.state.model;
		handleBillingResponse(session, model, { status: 200, headers: { "x-radius-credit-pool": "payg" } });
		expect(stripAnsi(footer.render(120)[1])).toContain("(payg)");
		handleBillingResponse(session, model, { status: 200, headers: {} });
		expect(stripAnsi(footer.render(120)[1])).not.toMatch(/\((sub|payg)\)/);
	});

	it("keeps the last Radius response local to its session", () => {
		const first = createSession({ sessionName: "", provider: "radius" });
		const second = createSession({ sessionName: "", provider: "radius" });
		handleBillingResponse(first, first.state.model, { status: 200, headers: { "x-radius-credit-pool": "plan" } });
		const footer = new FooterComponent(second, createFooterData(1));
		expect(stripAnsi(footer.render(120)[1])).not.toContain("(sub)");
	});

	it("forgets the previous Radius label after a response from another model or provider", () => {
		const session = createSession({ sessionName: "", provider: "radius" });
		const model = session.state.model;
		const footer = new FooterComponent(session, createFooterData(1));
		const plan = { status: 200, headers: { "x-radius-credit-pool": "plan" } };
		for (const other of [
			{ ...model, id: "other-model" },
			{ ...model, provider: "radius-dev" },
			{ ...model, api: "openai-responses" },
		]) {
			handleBillingResponse(session, model, plan);
			expect(stripAnsi(footer.render(120)[1])).toContain("(sub)");
			handleBillingResponse(session, other, plan);
			expect(stripAnsi(footer.render(120)[1])).not.toMatch(/\((sub|payg)\)/);
		}
	});

	it("follows Radius overflow and replenishment without changing session cost", () => {
		const session = createSession({
			sessionName: "",
			provider: "radius",
			usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = () => stripAnsi(footer.render(120)[1]);
		const model = session.state.model;
		const payg = { status: 200, headers: { "x-radius-credit-pool": "payg" } };
		handleBillingResponse(session, model, { status: 200, headers: { "x-radius-credit-pool": "plan" } });
		expect(stats()).toContain("$0.500 (sub)");
		handleBillingResponse(session, model, payg);
		expect(stats()).toContain("$0.500 (payg)");
		handleBillingResponse(session, model, { status: 502, headers: {} });
		expect(stats()).toContain("$0.500 (payg)");
		handleBillingResponse(session, model, { status: 200, headers: { "x-radius-credit-pool": "plan" } });
		expect(stats()).toContain("$0.500 (sub)");
	});

	it("marks explicitly identified subscription auth", () => {
		const session = createSession({ sessionName: "", provider: "anthropic", usingSubscription: true });
		const footer = new FooterComponent(session, createFooterData(1));

		expect(stripAnsi(footer.render(120)[1])).toContain("$0.000 (sub)");
	});

	it("does not mark generic OAuth sign-in as a subscription", () => {
		const session = createSession({
			sessionName: "",
			provider: "openrouter",
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { total: 1.234 },
			},
		});
		const footer = new FooterComponent(session, createFooterData(1));
		const stats = stripAnsi(footer.render(120)[1]);

		expect(stats).toContain("$1.234");
		expect(stats).not.toContain("(sub)");
	});
});
