/**
 * Goal tools register with defaultActive: false so they stay out of the startup tool
 * surface when no Goal is active, and any direct call is rejected without persisting a
 * transition or changing the tool policy. Split out of smoke-runtime.mjs so each
 * maintenance script stays inside the commit size budget.
 */
export async function assertInactiveGoalSurface({ assert, goalNames, activeNames, thirdParty, manager, agentSession, context }) {
	const activeToolNamesBefore = agentSession.getActiveToolNames();
	for (const name of goalNames) {
		assert.equal(activeNames.includes(name), false, `${name} must stay inactive without an active Goal`);
		const definition = thirdParty.tools.get(name).definition;
		assert.equal(definition.defaultActive, false, `${name} must declare defaultActive: false`);
		assert.match(definition.description, /Tool visibility alone does not activate Goal mode/u);
		const branchBefore = JSON.stringify(manager.getBranch());
		const params = {
			goal_complete: { goal_id: "inactive-smoke-goal", summary: "Fixture completion evidence" },
			goal_blocked: { goal_id: "inactive-smoke-goal", reason: "Fixture blocker", evidence: "Fixture evidence", repeated_turns: 3 },
			goal_wait: { goal_id: "inactive-smoke-goal", reason: "Fixture external wait" },
			goal_continue: { goal_id: "inactive-smoke-goal", next_action: "Fixture next action" },
		}[name];
		const rejected = await definition.execute(`inactive-${name}`, params, undefined, undefined, context);
		assert.match(rejected.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"), /rejected: no active goal/u);
		assert.notEqual(rejected.terminate, true, "inactive Goal tools must not terminate ordinary work");
		assert.equal(JSON.stringify(manager.getBranch()), branchBefore, "inactive calls must not persist Goal transitions");
		assert.deepEqual(agentSession.getActiveToolNames(), activeToolNamesBefore, "inactive calls must not change the tool policy");
	}
}
