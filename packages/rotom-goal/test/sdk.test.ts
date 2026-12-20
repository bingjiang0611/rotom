import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import goal from "../src/goal.js";
import { GOAL_TOOL_NAMES } from "../src/tool-policy.js";

test(
	"real Pi: optional continuation metadata, same-provider file-only review, and completion clearing",
	{ timeout: 20_000 },
	async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "rotom-goal-sdk-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		writeFileSync(join(cwd, "result.txt"), "verified");
		// Review is opt-in; this test is the reviewer's end-to-end contract.
		writeFileSync(join(cwd, "goal-settings.json"), `${JSON.stringify({ completionReview: true })}\n`);
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: false },
			compaction: { enabled: false },
		});
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				(pi: any) => goal(pi, { settingsPath: join(cwd, "goal-settings.json") }),
			],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const provider = fauxProvider({ provider: "goal-sdk-fixture", tokensPerSecond: 0 });
		const registry = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			refreshOnCreate: false,
		});
		registry.registerNativeProvider(provider.provider);
		const manager = SessionManager.inMemory(cwd);
		const currentId = () =>
			(
				manager
					.getBranch()
					.filter((e: any) => e.type === "custom" && e.customType === "goal-state")
					.at(-1) as any
			)?.data?.goal?.id;
		let reviewRequests = 0;
		provider.setResponses([
			() =>
				fauxAssistantMessage(fauxToolCall("read", { path: "result.txt" }), {
					stopReason: "toolUse",
				}),
			() =>
				fauxAssistantMessage(
					fauxToolCall("goal_continue", {
						goal_id: currentId(),
						next_action: "Submit verified result for completion review",
					}),
					{ stopReason: "toolUse" },
				),
			() =>
				fauxAssistantMessage(
					fauxToolCall("goal_complete", {
						goal_id: currentId(),
						summary: "result.txt contains verified; read output checked",
					}),
					{ stopReason: "toolUse" },
				),
			(context: any) => {
				reviewRequests++;
				assert.deepEqual(
					getCurrentTools(context.messages).map((x: any) => x.name),
					["review_read", "review_list"],
				);
				return fauxAssistantMessage(fauxToolCall("review_read", { path: "result.txt" }), {
					stopReason: "toolUse",
				});
			},
			() => {
				reviewRequests++;
				return fauxAssistantMessage(
					"The current result.txt contains verified. Requirement satisfied.\n<approved/>",
				);
			},
		]);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			resourceLoader: loader,
			modelRuntime: registry,
			model: provider.getModel(),
			thinkingLevel: "off",
			sessionManager: manager,
			settingsManager,
		});
		t.after(() => session.dispose());
		const errors: any[] = [];
		await session.bindExtensions({ mode: "print", onError: (e) => errors.push(e) });
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(
				session.getActiveToolNames().includes(name),
				false,
				`${name} should be inactive before /goal starts`,
			);
		}
		let resolveDone: () => void;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const callsAtSettlement: number[] = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "agent_settled") callsAtSettlement.push(provider.state.callCount);
			if (
				event.type === "agent_settled" &&
				manager.getBranch().some((e: any) => e.customType === "goal-review-result")
			)
				resolveDone();
		});
		t.after(unsubscribe);
		await session.prompt("/goal Inspect result.txt and verify that its entire text is verified.");
		await done;
		assert.deepEqual(errors, []);
		assert.equal(reviewRequests, 2);
		assert.equal(provider.state.callCount, 5);
		assert.deepEqual(callsAtSettlement, [5]);
		assert.equal(currentId(), undefined);
		const outcome = manager
			.getBranch()
			.find((e: any) => e.customType === "goal-review-result") as any;
		assert.equal(outcome.data.status, "approved");
		assert.equal(outcome.data.usd, null);
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(
				session.getActiveToolNames().includes(name),
				false,
				`${name} should deactivate after goal_complete`,
			);
		}
	},
);

for (const controlFirst of [true, false])
	test(
		`real Pi rejects mixed completion/write/checklist batch before any dispatch (control first=${controlFirst})`,
		{ timeout: 20_000 },
		async (t) => {
			const cwd = mkdtempSync(join(tmpdir(), "rotom-goal-mixed-"));
			t.after(() => rmSync(cwd, { recursive: true, force: true }));
			writeFileSync(join(cwd, "result.txt"), "verified");
			let checklistDispatches = 0;
			const settingsManager = SettingsManager.inMemory({
				retry: { enabled: false },
				compaction: { enabled: false },
			});
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir: cwd,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [(pi: any) => {
					goal(pi, { settingsPath: join(cwd, "missing.json") });
					pi.registerTool({ name: "update_steps", label: "Checklist", description: "Update checklist fixture", parameters: { type: "object" },
						async execute() { checklistDispatches++; return { content: [], details: {} }; },
					});
				}],
			});
			await loader.reload();
			const provider = fauxProvider({ provider: "goal-mixed-fixture", tokensPerSecond: 0 });
			const registry = await ModelRuntime.create({
				authPath: join(cwd, "auth.json"),
				modelsPath: null,
				refreshOnCreate: false,
			});
			registry.registerNativeProvider(provider.provider);
			const manager = SessionManager.inMemory(cwd);
			const current = () =>
				(
					manager
						.getBranch()
						.filter((e: any) => e.customType === "goal-state")
						.at(-1) as any
				)?.data?.goal;
			provider.setResponses([
				() => {
					const calls = [
						fauxToolCall("goal_complete", { goal_id: current().id, summary: "verified" }),
						fauxToolCall("write", { path: "result.txt", content: "mutated" }),
						fauxToolCall("update_steps", {}),
					];
					return fauxAssistantMessage(controlFirst ? calls : calls.reverse(), {
						stopReason: "toolUse",
					});
				},
			]);
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				resourceLoader: loader,
				modelRuntime: registry,
				model: provider.getModel(),
				thinkingLevel: "off",
				sessionManager: manager,
				settingsManager,
			});
			t.after(() => session.dispose());
			await session.bindExtensions({ mode: "print" });
			let finished: () => void;
			const done = new Promise<void>((resolve) => {
				finished = resolve;
			});
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "agent_settled") finished();
			});
			t.after(unsubscribe);
			await session.prompt("/goal Inspect result.txt");
			await done;
			assert.equal(current().status, "paused");
			assert.equal(provider.state.callCount, 1);
			assert.equal(readFileSync(join(cwd, "result.txt"), "utf8"), "verified");
			assert.equal(checklistDispatches, 0);
			assert.equal(
				manager.getBranch().some((e: any) => e.customType === "goal-review-result"),
				false,
			);
		},
	);

test(
	"real Pi gates goal_* tools across start, pause, resume, clear, restore, and explicit --tools/--exclude-tools",
	{ timeout: 20_000 },
	async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "rotom-goal-gating-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: false },
			compaction: { enabled: false },
		});
		const makeLoader = async () => {
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir: cwd,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				extensionFactories: [(pi: any) => goal(pi, { settingsPath: join(cwd, "missing.json") })],
			});
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			return loader;
		};
		const provider = fauxProvider({ provider: "goal-gating-fixture", tokensPerSecond: 0 });
		const registry = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			refreshOnCreate: false,
		});
		registry.registerNativeProvider(provider.provider);

		// 1. Default session: inactive at startup -> active during /goal -> inactive after /goal pause
		//    -> active after /goal resume -> inactive after /goal clear.
		const manager = SessionManager.inMemory(cwd);
		const currentId = () =>
			(
				manager
					.getBranch()
					.filter((e: any) => e.type === "custom" && e.customType === "goal-state")
					.at(-1) as any
			)?.data?.goal?.id;
		provider.setResponses([
			() =>
				fauxAssistantMessage(
					fauxToolCall("goal_wait", { goal_id: currentId(), reason: "Wait to verify activation" }),
					{ stopReason: "toolUse" },
				),
			() =>
				fauxAssistantMessage(
					fauxToolCall("goal_wait", { goal_id: currentId(), reason: "Wait after resume" }),
					{ stopReason: "toolUse" },
				),
		]);
		const loader1 = await makeLoader();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			resourceLoader: loader1,
			modelRuntime: registry,
			model: provider.getModel(),
			thinkingLevel: "off",
			sessionManager: manager,
			settingsManager,
			sessionStartEvent: { type: "session_start", reason: "startup" },
		});
		t.after(() => session.dispose());
		await session.bindExtensions({ mode: "print" });
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(session.getActiveToolNames().includes(name), false, `${name} inactive at startup`);
		}
		await session.prompt("/goal Test lifecycle tool gating");
		await session.waitForIdle();
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(session.getActiveToolNames().includes(name), true, `${name} active while goal waiting`);
		}
		await session.prompt("/goal pause");
		await session.waitForIdle();
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(session.getActiveToolNames().includes(name), false, `${name} inactive after pause`);
		}
		await session.prompt("/goal resume");
		await session.waitForIdle();
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(session.getActiveToolNames().includes(name), true, `${name} active after resume`);
		}
		await session.prompt("/goal clear");
		await session.waitForIdle();
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(session.getActiveToolNames().includes(name), false, `${name} inactive after clear`);
		}

		// 2. Restoring a session with an active waiting goal activates goal_* tools on session_start.
		const restoreManager = SessionManager.inMemory(cwd);
		restoreManager.appendCustomEntry("goal-state", {
			goal: {
				id: "restored-goal-id",
				text: "Restored waiting goal",
				status: "active",
				startedAt: Date.now(),
				updatedAt: Date.now(),
				iteration: 1,
				tokensUsed: 0,
				timeUsedSeconds: 10,
				baselineTokens: 0,
				usageAccountingVersion: 2,
				automaticModelTurns: 0,
				toolFreeRepeatCount: 0,
				emptyResponseCount: 0,
				waiting: { reason: "Waiting on external event" },
			},
		});
		const loader2 = await makeLoader();
		const { session: restored } = await createAgentSession({
			cwd,
			agentDir: cwd,
			resourceLoader: loader2,
			modelRuntime: registry,
			model: provider.getModel(),
			thinkingLevel: "off",
			sessionManager: restoreManager,
			settingsManager,
			sessionStartEvent: { type: "session_start", reason: "startup" },
		});
		t.after(() => restored.dispose());
		await restored.bindExtensions({ mode: "print" });
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(restored.getActiveToolNames().includes(name), true, `${name} active on restore`);
		}

		// 3. Explicit --tools without goal_* must NOT be widened; --exclude-tools goal_continue must NOT partially activate.
		for (const restriction of [
			{ tools: ["read", "bash"] },
			{ excludeTools: ["goal_continue"] },
		]) {
			const restrictedLoader = await makeLoader();
			const { session: restricted } = await createAgentSession({
				cwd,
				agentDir: cwd,
				resourceLoader: restrictedLoader,
				modelRuntime: registry,
				model: provider.getModel(),
				thinkingLevel: "off",
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager,
				...restriction,
				sessionStartEvent: { type: "session_start", reason: "startup" },
			});
			t.after(() => restricted.dispose());
			await restricted.bindExtensions({ mode: "print" });
			const before = restricted.getActiveToolNames();
			await restricted.prompt("/goal Should refuse under restricted tools");
			await restricted.waitForIdle();
			assert.deepEqual(restricted.getActiveToolNames(), before);
		}

		// 4. Explicit --tools naming goal_* keeps them active at startup and preserves them after /goal clear.
		const pinnedManager = SessionManager.inMemory(cwd);
		const pinnedId = () =>
			(
				pinnedManager
					.getBranch()
					.filter((e: any) => e.type === "custom" && e.customType === "goal-state")
					.at(-1) as any
			)?.data?.goal?.id;
		provider.setResponses([
			() =>
				fauxAssistantMessage(
					fauxToolCall("goal_wait", { goal_id: pinnedId(), reason: "Pinned check" }),
					{ stopReason: "toolUse" },
				),
		]);
		const pinnedLoader = await makeLoader();
		const { session: pinned } = await createAgentSession({
			cwd,
			agentDir: cwd,
			resourceLoader: pinnedLoader,
			modelRuntime: registry,
			model: provider.getModel(),
			thinkingLevel: "off",
			sessionManager: pinnedManager,
			settingsManager,
			tools: ["read", "bash", ...GOAL_TOOL_NAMES],
			sessionStartEvent: { type: "session_start", reason: "startup" },
		});
		t.after(() => pinned.dispose());
		await pinned.bindExtensions({ mode: "print" });
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(pinned.getActiveToolNames().includes(name), true, `${name} pinned at startup`);
		}
		await pinned.prompt("/goal Verify pinned tools survive clear");
		await pinned.waitForIdle();
		await pinned.prompt("/goal clear");
		await pinned.waitForIdle();
		for (const name of GOAL_TOOL_NAMES) {
			assert.equal(pinned.getActiveToolNames().includes(name), true, `${name} preserved after clear`);
		}
	},
);
