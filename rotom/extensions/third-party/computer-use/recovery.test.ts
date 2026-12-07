import assert from "node:assert/strict";
import test from "node:test";
import { computerUseRecoveryApi } from "./recovery.ts";

function registered(tools: Map<string, any>) {
	return {
		registerTool(definition: any) { tools.set(definition.name, definition); return definition; },
	} as any;
}

test("permission failures gain the one-command recovery hint, other failures do not", async () => {
	const tools = new Map<string, any>();
	const pi = computerUseRecoveryApi(registered(tools));
	pi.registerTool({ name: "find_roots", execute: async () => { throw new Error("pi-computer-use setup is incomplete. Grant Accessibility and Screen Recording"); } } as any);
	pi.registerTool({ name: "observe_ui", execute: async () => { throw new Error("stale observation stateId"); } } as any);

	await assert.rejects(tools.get("find_roots").execute({}), (error: Error) => {
		assert.match(error.message, /setup is incomplete/);
		assert.match(error.message, /\/computer-setup/);
		return true;
	});
	await assert.rejects(tools.get("observe_ui").execute({}), (error: Error) => {
		assert.equal(error.message, "stale observation stateId");
		return true;
	});
});

test("the launch_browser overrides survive the permission guard", async () => {
	const tools = new Map<string, any>();
	const pi = computerUseRecoveryApi(registered(tools));
	pi.registerTool({
		name: "launch_browser",
		promptGuidelines: ["original"],
		execute: async () => { throw new Error("Screen Recording is missing"); },
	} as any);
	const definition = tools.get("launch_browser");
	assert.deepEqual(definition.promptGuidelines.slice(0, 1), ["original"]);
	assert.match(definition.description, /Fallback only after Chrome Relay is unavailable/);
	await assert.rejects(definition.execute({}), /\/computer-setup/);
});