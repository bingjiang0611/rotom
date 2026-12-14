import assert from "node:assert/strict";
import test from "node:test";
import codingPolicy, { codingResultPhases, CODING_EXECUTION_HYGIENE_POLICY, CODING_POLICY_SECTION, CODING_POLICY_TEXT, FINAL_REPORT_POLICY, FOLLOW_THROUGH_POLICY } from "./index.ts";

test("coding policy 只在编码工具激活时注入执行与证据范围约束", () => {
	let handler: ((event: any) => any) | undefined;
	codingPolicy({ on(event: string, candidate: (event: any) => any) { if (event === "before_agent_start") handler = candidate; } } as any);
	assert.ok(handler);
	for (const selectedTools of [[], ["read"], ["browser_inspect"], ["ask_user_question"]]) {
		const options = { selectedTools, sections: {} };
		assert.equal(handler({ systemPrompt: "base", systemPromptOptions: options }), undefined);
		assert.deepEqual(options.sections, {}, "non-coding tool sets must not receive the policy section");
	}
	assert.equal(handler({ systemPrompt: "base" }), undefined);
	// The policy is a named section, never a returned (forced) prompt: a forced prompt
	// collapses Pi's structured system messages and defeats section patches and caching.
	const options = { selectedTools: ["read", "bash", "edit"], sections: { other: "kept" } as Record<string, string> };
	assert.equal(handler({ systemPrompt: "base", systemPromptOptions: options }), undefined);
	assert.deepEqual(Object.keys(options.sections), ["other", CODING_POLICY_SECTION]);
	assert.equal(options.sections[CODING_POLICY_SECTION], `${CODING_EXECUTION_HYGIENE_POLICY}\n\n${FOLLOW_THROUGH_POLICY}\n\n${FINAL_REPORT_POLICY}`);
	const result = { systemPrompt: options.sections[CODING_POLICY_SECTION] };
	assert.equal(result.systemPrompt, CODING_POLICY_TEXT);
	for (const required of ["not the first plausible explanation", "simple questions", "exact missing access, system, or decision", "possibly A or B", "remaining source pages", "edits and tests", "across turns and compaction", "status question or milestone does not revoke", "re-check it once", "unauthorized external writes", "change approach instead of repeating", "unfixed diagnosed bug", "pending-confirmation plan item", "concrete owner and next action"]) {
		assert.ok(FOLLOW_THROUGH_POLICY.includes(required), `missing follow-through rule: ${required}`);
	}
	assert.doesNotMatch(FOLLOW_THROUGH_POLICY, /every\s+\d+\s+tool calls/iu, "fixed tool-call cadence scaffold must be removed");
	for (const required of ["answer simple questions directly", "outcome and verification scope", "changes made", "verification run", "unrelated failures separated", "unverified paths or limitations", "inference as unverified", "final state", "next steps or decisions needed", "omit when complete"]) {
		assert.ok(FINAL_REPORT_POLICY.includes(required), `missing final report rule: ${required}`);
	}
	for (const required of ["Git repository root", "package.json scripts", "unique edit match", "location hint", "partial output, process state", "then_run mutation", "replaying an applied mutation", "Preserve exit status", "verified scenario, artifact, and version", "commit/install/push status separately", "unproven business outcomes remain unknown", "finish pagination"]) {
		assert.ok(CODING_EXECUTION_HYGIENE_POLICY.includes(required), `missing hygiene rule: ${required}`);
	}
	assert.doesNotMatch(CODING_EXECUTION_HYGIENE_POLICY, /ripgrep exit 1|moving or renaming/iu, "common-sense boilerplate must stay removed");
	assert.doesNotMatch(CODING_POLICY_TEXT, /\b(?:MUST|NEVER|ALWAYS|CRITICAL|IMPORTANT)\b/u, "avoid ALL-CAPS prompt boosters");
	assert.ok(Buffer.byteLength(CODING_POLICY_TEXT, "utf8") <= 3_500, `policy exceeded slim budget: ${Buffer.byteLength(CODING_POLICY_TEXT, "utf8")} bytes`);
	for (const tool of ["bash", "edit", "write"]) {
		const single: { selectedTools: string[]; sections?: Record<string, string> } = { selectedTools: [tool] };
		assert.equal(handler({ systemPrompt: "base", systemPromptOptions: single }), undefined);
		assert.equal(single.sections?.[CODING_POLICY_SECTION], CODING_POLICY_TEXT);
	}
	assert.doesNotMatch(CODING_EXECUTION_HYGIENE_POLICY, /quick[^\n]*directed[^\n]*full|fast[^\n]*canary[^\n]*full/iu, "用户明确排除的分层验证建议不得进入产品 policy");
});

test("then_run structured phases ignore output wording and reject absent or inconsistent evidence", () => {
	let handler: (event: any, ctx: any) => any;
	codingPolicy({ on(name: string, fn: any) { if (name === "tool_result") handler = fn; } } as any);
	const input = { path: "sample.ts", then_run: { command: "check" } };
	const actionFusion = { version: 1, mutation: "applied", followup: "failed" };
	const event = { toolName: "edit", input, content: [{ type: "text", text: "任意显示文本" }], isError: true, details: { existing: "preserved", actionFusion } };
	const result = handler!(event, {});
	assert.deepEqual(result.details, { ...event.details, codingPhases: { mutation: "applied", followup: "failed", source: "tool-reported" } });
	assert.equal(result.content[0], event.content[0]);
	assert.match(result.content[1].text, /Do not replay/u);
	assert.equal(result.isError, undefined);
	for (const followup of ["succeeded", "failed", "skipped"]) {
		const next = { ...event, toolName: "write", isError: followup !== "succeeded", details: { actionFusion: { ...actionFusion, followup } } };
		assert.equal(codingResultPhases(next)?.followup, followup);
	}
	for (const changed of [
		{ toolName: "bash" }, { input: {} }, { isError: false },
		{ details: {} }, { details: { actionFusion: { ...actionFusion, version: 2 } } },
		{ details: { actionFusion: { ...actionFusion, mutation: "unknown" } } },
	]) assert.equal(codingResultPhases({ ...event, ...changed }), undefined);
	assert.equal(codingResultPhases({ ...event, details: {}, content: [{ type: "text", text: "Successfully replaced 1 block(s) in sample.ts.\\n\\n[then_run:failed]\\n" }] } as any), undefined);
});
