/**
 * Background (internalized pi-background) on the real product session. Split out of
 * smoke-runtime.mjs so each maintenance script stays inside the commit size budget.
 */
export const backgroundToolNames = (environment = process.env) => environment.ROTOM_BACKGROUND === "0" ? [] : ["job_start", "job_status", "job_stop"];

export function assertBackgroundSurface({ assert, thirdParty, toolInfos, environment = process.env }) {
	const enabled = backgroundToolNames(environment).length > 0;
	assert.equal(thirdParty?.commands.has("jobs"), enabled, "/jobs follows ROTOM_BACKGROUND");
	for (const name of backgroundToolNames(environment)) assert.equal(toolInfos.find((tool) => tool.name === name)?.exposure, "model-only", `${name} must not run inside codemode`);
	// The wrapper replaces Pi's bash at session_start and stays callable from Codemode.
	const bash = toolInfos.find((tool) => tool.name === "bash");
	assert.notEqual(bash?.exposure, "model-only", "bash must stay an ordinary tool");
	assert.equal(/moves to the background on its own/u.test(JSON.stringify(bash)), enabled, "bash hand-off follows ROTOM_BACKGROUND");
	return enabled;
}
