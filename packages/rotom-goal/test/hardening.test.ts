import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GoalCommandController } from "../src/commands.js";
import { isRetryableGoalInterruption, isTerminalProviderGoalInterruption } from "../src/errors.js";
import { registerGoalLifecycle } from "../src/lifecycle.js";
import { createGoal, GoalRuntime, goalSummary, incrementGoal, resetGoalSafetyEpoch } from "../src/runtime.js";
import { GoalRunController } from "../src/run-protocol.js";
import {
	DEFAULT_GOAL_SETTINGS,
	normalizeGoalSettings,
	readGoalSettings,
	saveGoalSettings,
} from "../src/settings.js";
import { GOAL_TOOL_NAMES } from "../src/tool-policy.js";
import { registerGoalTools } from "../src/tools.js";
import {
	createGoalStatePersistenceCursor,
	loadGoalStateFromSession,
	shouldPersistGoalState,
} from "../src/persistence.js";

function fixture(
	t: any,
	options: { settings?: unknown; tokenBudget?: number; entries?: any[] } = {},
) {
	const cwd = mkdtempSync(join(tmpdir(), "rotom-goal-hardening-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const settingsPath = join(cwd, "goal-settings.json");
	if (options.settings !== undefined) {
		writeFileSync(settingsPath, `${JSON.stringify(options.settings, null, 2)}\n`);
	}
	const events = new EventEmitter();
	const tools = new Map<string, any>();
	const handlers = new Map<string, any>();
	const entries: any[] = options.entries ? structuredClone(options.entries) : [];
	const sent: string[] = [];
	const notices: string[] = [];
	const sessionManager = {
		getBranch: () => entries,
		getEntries: () => entries,
		getSessionId: () => "hardening",
	};
	const pi: any = {
		events,
		registerTool: (definition: any) => tools.set(definition.name, definition),
		registerCommand() {},
		on: (event: string, handler: any) => handlers.set(event, handler),
		getActiveTools: () => [...GOAL_TOOL_NAMES],
		appendEntry: (customType: string, data: any) =>
			entries.push({ type: "custom", customType, data: structuredClone(data) }),
		sendMessage() {},
		sendUserMessage: (text: string) => sent.push(text),
	};
	const ctx: any = {
		cwd,
		mode: "print",
		sessionManager,
		hasUI: false,
		ui: { notify: (message: string) => notices.push(message), setStatus() {}, confirm: async () => true },
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
	};
	const runtime = new GoalRuntime(pi);
	runtime.bindWorkflowSession(sessionManager);
	assert.equal(runtime.acquireWorkflow(), true);
	runtime.activeGoal = createGoal("Hardening fixture objective", options.tokenBudget, 0);
	runtime.beginAgentRun(runtime.activeGoal.id, "automatic");
	registerGoalTools(pi, runtime);
	const controller = new GoalRunController(runtime, new GoalCommandController(runtime));
	registerGoalLifecycle(pi, runtime, controller, { settingsPath });
	t.after(() => {
		runtime.clearGoalWaitTimer();
		runtime.clearCompletionStatusTimer();
		runtime.cancelContinuationWork();
	});
	return { cwd, settingsPath, runtime, ctx, pi, entries, sent, notices, handlers };
}

function addUsage(h: ReturnType<typeof fixture>, tokens: number) {
	h.entries.push({ type: "message", message: { role: "assistant", usage: { totalTokens: tokens } } });
}

function automaticTurn(h: ReturnType<typeof fixture>) {
	return h.runtime.recordAutomaticTurn(h.ctx, { role: "assistant", stopReason: "toolUse" });
}

function goalStateEntries(entries: any[]) {
	return entries.filter((entry) => entry.customType === "goal-state");
}

test("goal-state persistence coalesces counter-only turns while keeping exact resume fidelity", async (t) => {
	const settings = {
		continuationLimits: { automaticTurns: null },
		checkpoints: { automaticTurns: null, tokens: null },
	};
	const h = fixture(t, { settings });
	h.runtime.settings = normalizeGoalSettings(settings)!;
	h.runtime.persistGoal(h.runtime.activeGoal!);
	for (let turn = 1; turn <= 100; turn++) {
		addUsage(h, 1_000);
		h.runtime.activeGoal = incrementGoal(h.runtime.activeGoal!);
		automaticTurn(h);
		assert.equal(h.runtime.activeGoal!.tokensUsed, turn * 1_000);
		assert.equal(h.runtime.activeGoal!.automaticModelTurns, turn);
	}
	const persisted = goalStateEntries(h.entries);
	assert.ok(persisted.length < 15, `expected <15 goal-state entries, got ${persisted.length}`);
	assert.ok(persisted.length >= 2, "structural start plus periodic checkpoints must persist");
	const last = persisted.at(-1)!.data.goal;
	assert.equal(last.iteration, 100);
	assert.equal(last.automaticModelTurns, 100);
	assert.equal(last.tokensUsed, 100_000);
	assert.equal(last.checkpointWindowTurns, 100);

	const reloaded = loadGoalStateFromSession({
		sessionManager: { getBranch: () => h.entries },
	});
	assert.equal(reloaded.goal?.id, h.runtime.activeGoal!.id);
	assert.equal(reloaded.goal?.tokensUsed, 100_000);
	assert.equal(reloaded.goal?.automaticModelTurns, 100);
	assert.equal(reloaded.goal?.iteration, 100);

	const restored = fixture(t, { settings, entries: h.entries });
	await restored.handlers.get("session_start")({}, restored.ctx);
	assert.equal(restored.runtime.activeGoal?.id, last.id);
	assert.equal(restored.runtime.activeGoal?.status, "active");
	assert.equal(restored.runtime.activeGoal?.tokensUsed, 100_000);
	assert.equal(restored.runtime.activeGoal?.automaticModelTurns, 100);
	assert.equal(restored.runtime.activeGoal?.iteration, 100);
});

test("default soft checkpoint pauses an unbounded goal and resume advances the window", async (t) => {
	assert.deepEqual(DEFAULT_GOAL_SETTINGS.checkpoints, { automaticTurns: 60, tokens: 30_000_000 });
	assert.deepEqual(normalizeGoalSettings({})?.checkpoints, {
		automaticTurns: 60,
		tokens: 30_000_000,
	});
	const h = fixture(t);
	h.runtime.settings = DEFAULT_GOAL_SETTINGS;
	for (let turn = 1; turn < 60; turn++) {
		addUsage(h, 1_000);
		assert.equal(automaticTurn(h), false);
		assert.equal(h.runtime.activeGoal!.status, "active");
	}
	addUsage(h, 1_000);
	assert.equal(automaticTurn(h), true);
	assert.equal(h.runtime.activeGoal!.status, "paused");
	assert.equal(h.runtime.activeGoal!.safetyPauseCause, "checkpoint");
	assert.equal(h.runtime.activeGoal!.stopReason, "checkpoint");
	assert.equal(h.runtime.activeGoal!.checkpointWindowTurns, 60);
	assert.equal(h.sent.length, 0);
	assert.match(h.notices.at(-1)!, /Soft checkpoint reached/);
	assert.match(h.notices.at(-1)!, /\/goal resume/);

	await new GoalCommandController(h.runtime).resumeGoal(h.ctx);
	assert.equal(h.runtime.activeGoal!.status, "active");
	assert.equal(h.runtime.activeGoal!.safetyResetPending, true);
	assert.equal(h.runtime.activeGoal!.checkpointWindowTurns, 0);
	assert.equal(h.runtime.activeGoal!.checkpointTokenBaseline, h.runtime.activeGoal!.tokensUsed);
	assert.equal(h.sent.length, 1);
	// The owned resume prompt commits the promised safety reset when it starts.
	h.runtime.activeGoal = resetGoalSafetyEpoch(h.runtime.activeGoal!);
	assert.equal(h.runtime.activeGoal.safetyPauseCause, undefined);
	h.runtime.beginAgentRun(h.runtime.activeGoal.id, "automatic");
	for (let turn = 1; turn < 60; turn++) {
		addUsage(h, 1_000);
		assert.equal(automaticTurn(h), false);
		assert.equal(h.runtime.activeGoal!.status, "active");
	}
	addUsage(h, 1_000);
	assert.equal(automaticTurn(h), true);
	assert.equal(h.runtime.activeGoal!.status, "paused");
	assert.equal(h.runtime.activeGoal!.safetyPauseCause, "checkpoint");
	assert.equal(h.runtime.activeGoal!.checkpointWindowTurns, 60);
});

test("soft checkpoints support token thresholds, explicit budgets, disabling, and settings persistence", (t) => {
	const h = fixture(t);
	h.runtime.settings = {
		...DEFAULT_GOAL_SETTINGS,
		checkpoints: { automaticTurns: null, tokens: 1_000 },
	};
	addUsage(h, 1_500);
	assert.equal(automaticTurn(h), true);
	assert.equal(h.runtime.activeGoal!.status, "paused");
	assert.equal(h.runtime.activeGoal!.safetyPauseCause, "checkpoint");
	assert.match(h.notices.at(-1)!, /tokens in this window/);

	const budgeted = fixture(t, { tokenBudget: 50_000_000 });
	budgeted.runtime.settings = DEFAULT_GOAL_SETTINGS;
	addUsage(budgeted, 35_000_000);
	assert.equal(automaticTurn(budgeted), false);
	assert.equal(budgeted.runtime.activeGoal!.status, "active");
	addUsage(budgeted, 15_000_000);
	budgeted.runtime.recordGoalUsage(budgeted.runtime.activeGoal!, budgeted.ctx);
	assert.equal(budgeted.runtime.limitActiveGoalForBudget(budgeted.ctx, false), true);
	assert.equal(budgeted.runtime.activeGoal!.status, "budget_limited");

	const disabled = fixture(t, {
		settings: {
			continuationLimits: { automaticTurns: null },
			checkpoints: { automaticTurns: null, tokens: null },
		},
	});
	disabled.runtime.settings = normalizeGoalSettings({
		continuationLimits: { automaticTurns: null },
		checkpoints: { automaticTurns: null, tokens: null },
	})!;
	assert.deepEqual(disabled.runtime.settings.checkpoints, { automaticTurns: null, tokens: null });
	for (let turn = 1; turn <= 80; turn++) {
		addUsage(disabled, 1_000);
		assert.equal(automaticTurn(disabled), false);
	}
	assert.equal(disabled.runtime.activeGoal!.status, "active");
	assert.equal(disabled.runtime.activeGoal!.checkpointWindowTurns, 80);

	const settingsPath = join(disabled.cwd, "saved-settings.json");
	saveGoalSettings(
		{
			...DEFAULT_GOAL_SETTINGS,
			checkpoints: { automaticTurns: 12, tokens: 500_000 },
		},
		settingsPath,
	);
	const loaded = readGoalSettings(settingsPath);
	assert.equal(loaded.kind, "loaded");
	if (loaded.kind === "loaded") {
		assert.deepEqual(loaded.settings.checkpoints, { automaticTurns: 12, tokens: 500_000 });
	}
	assert.equal(normalizeGoalSettings({ checkpoints: { automaticTurns: 0 } }), undefined);
	assert.equal(normalizeGoalSettings({ checkpoints: { tokens: "many" } }), undefined);
});

test("terminal provider auth, quota, and circuit-breaker errors pause instead of re-driving continuation", (t) => {
	const auth = fixture(t);
	const authError = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "401 Unauthorized: invalid api key",
	};
	assert.equal(isTerminalProviderGoalInterruption(authError), true);
	assert.equal(isRetryableGoalInterruption(authError), false);
	auth.handlers.get("agent_end")({ messages: [authError] }, auth.ctx);
	assert.equal(auth.runtime.activeGoal!.status, "paused");
	assert.equal(auth.runtime.activeGoal!.stopReason, "provider_terminal");
	assert.equal(auth.runtime.goalRecovery, undefined);
	assert.equal(auth.sent.length, 0);
	assert.match(auth.notices.at(-1)!, /terminal provider\/auth\/circuit-breaker error/);

	const breaker = fixture(t);
	const breakerError = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "Circuit breaker open for provider resolver loop",
	};
	assert.equal(isTerminalProviderGoalInterruption(breakerError), true);
	assert.equal(isRetryableGoalInterruption(breakerError), false);
	breaker.handlers.get("agent_end")({ messages: [breakerError] }, breaker.ctx);
	assert.equal(breaker.runtime.activeGoal!.status, "paused");
	assert.equal(breaker.runtime.activeGoal!.stopReason, "provider_terminal");
	assert.equal(breaker.runtime.goalRecovery, undefined);
	assert.equal(breaker.sent.length, 0);

	const quota = fixture(t);
	const quotaError = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "insufficient_quota: quota exceeded",
	};
	assert.equal(isRetryableGoalInterruption(quotaError), false);
	quota.handlers.get("agent_end")({ messages: [quotaError] }, quota.ctx);
	assert.equal(quota.runtime.activeGoal!.status, "usage_limited");
	assert.equal(quota.runtime.goalRecovery, undefined);
	assert.equal(quota.sent.length, 0);

	const transient = fixture(t);
	const transientError = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "fetch failed",
	};
	assert.equal(isRetryableGoalInterruption(transientError), true);
	transient.handlers.get("agent_end")({ messages: [transientError] }, transient.ctx);
	assert.equal(transient.runtime.activeGoal!.status, "active");
	assert.equal(transient.runtime.goalRecovery?.kind, "provider_retry");
});

test("structural persistence signature covers baseline, accounting version, and safety counters", () => {
	const base = createGoal("Signature objective", undefined, 0);
	base.usageAccountingVersion = 2;
	base.emptyResponseCount = 0;
	base.toolFreeRepeatCount = 0;
	base.providerRecoveryWaitAttempts = 0;
	const cursor = createGoalStatePersistenceCursor(base, 1_000);
	assert.equal(shouldPersistGoalState(base, cursor, 1_001), false);
	const mutations: Array<(goal: typeof base) => void> = [
		(goal) => { goal.baselineTokens = 500; },
		(goal) => { delete goal.usageAccountingVersion; },
		(goal) => { goal.emptyResponseCount = 1; },
		(goal) => { goal.toolFreeRepeatCount = 1; },
		(goal) => { goal.lastToolFreeOutputFingerprint = "abc"; },
		(goal) => { goal.providerRecoveryWaitAttempts = 1; },
	];
	for (const mutate of mutations) {
		const next = structuredClone(base);
		mutate(next);
		assert.equal(shouldPersistGoalState(next, cursor, 1_001), true);
	}
});

test("session_before_compact persists even when usage recording is unavailable and session_tree resets tracking", (t) => {
	const settings = {
		continuationLimits: { automaticTurns: null },
		checkpoints: { automaticTurns: null, tokens: null },
	};
	const h = fixture(t, { settings });
	h.runtime.settings = normalizeGoalSettings(settings)!;
	h.runtime.persistGoal(h.runtime.activeGoal!);
	h.runtime.beginAgentRun(null, undefined);
	h.runtime.activeGoal = { ...h.runtime.activeGoal!, tokensUsed: 1_234 };
	const before = goalStateEntries(h.entries).length;
	assert.equal(h.runtime.canRecordGoalUsage(), false);
	h.handlers.get("session_before_compact")({}, h.ctx);
	const persisted = goalStateEntries(h.entries);
	assert.equal(persisted.length, before + 1);
	assert.equal(persisted.at(-1).data.goal.tokensUsed, 1_234);

	h.runtime.persistGoal(h.runtime.activeGoal!);
	assert.ok(h.runtime.goalStatePersistence);
	h.handlers.get("session_tree")({}, h.ctx);
	assert.equal(h.runtime.goalStatePersistence, undefined);

	h.runtime.persistGoal(h.runtime.activeGoal!);
	assert.ok(h.runtime.goalStatePersistence);
	h.runtime.activeGoal = { ...h.runtime.activeGoal!, status: "paused" };
	h.handlers.get("session_compact")({ reason: "manual", willRetry: false }, h.ctx);
	assert.equal(h.runtime.goalStatePersistence, undefined);
});

test("retryable errors mentioning 401/403 or transient OAuth refresh stay retryable; usage_limited wins cause", (t) => {
	for (const errorMessage of [
		"429 rate limit exceeded, retry after 401 seconds",
		"503 Service Unavailable (stream 403 reset)",
		"OAuth credential refresh failed: fetch failed (caused by: ECONNRESET)",
	]) {
		const assistant = { role: "assistant", content: [], stopReason: "error", errorMessage };
		assert.equal(isTerminalProviderGoalInterruption(assistant), false, errorMessage);
		assert.equal(isRetryableGoalInterruption(assistant), true, errorMessage);
	}
	for (const errorMessage of [
		"HTTP 401 Unauthorized: invalid api key",
		"status 403 Forbidden",
		"403 Forbidden",
		"invalid credentials",
	]) {
		const assistant = { role: "assistant", content: [], stopReason: "error", errorMessage };
		assert.equal(isTerminalProviderGoalInterruption(assistant), true, errorMessage);
	}
	const h = fixture(t);
	const billed = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "403 Forbidden: insufficient credits / billing",
	};
	h.handlers.get("agent_end")({ messages: [billed] }, h.ctx);
	assert.equal(h.runtime.activeGoal!.status, "usage_limited");
	assert.notEqual(h.runtime.activeGoal!.stopReason, "provider_terminal");
});

test("explicit-budget goals skip default turn checkpoints and summary shows token window usage", (t) => {
	const budgeted = fixture(t, { tokenBudget: 1_000_000 });
	budgeted.runtime.settings = DEFAULT_GOAL_SETTINGS;
	for (let turn = 1; turn <= 65; turn++) {
		addUsage(budgeted, 1_000);
		assert.equal(automaticTurn(budgeted), false);
		assert.equal(budgeted.runtime.activeGoal!.status, "active");
	}
	assert.equal(budgeted.runtime.activeGoal!.checkpointWindowTurns, 65);

	const tokenPause = fixture(t);
	tokenPause.runtime.settings = {
		...DEFAULT_GOAL_SETTINGS,
		checkpoints: { automaticTurns: null, tokens: 1_000 },
	};
	addUsage(tokenPause, 1_500);
	assert.equal(automaticTurn(tokenPause), true);
	const summary = goalSummary(tokenPause.runtime.activeGoal!, 60);
	assert.match(summary, /Soft checkpoint pause: 1 automatic responses and 1\.5k tokens in this window/);
});
