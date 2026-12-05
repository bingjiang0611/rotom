// Main-world `evaluate` without turning the Runtime domain on.
//
// `Runtime.enable` is not free: it materializes an execution context per frame and starts
// streaming `Runtime.consoleAPICalled` for the page, which the relay then has to keep up
// with for the rest of the attachment. That is why console capture is opt-in. Evaluating in
// the main world still needs a main-world object, so the relay reaches one without an event
// subscription:
//
//   Page.getFrameTree          -> the root frame
//   Page.createIsolatedWorld    -> a throwaway world name, so nothing collides
//   Runtime.evaluate "document" -> the document object in that isolated world
//   DOM.describeNode            -> its backendNodeId (a DOM identity, world-independent)
//   DOM.resolveNode             -> the same node as an object in the frame's main world
//   Runtime.callFunctionOn      -> the expression, with `document` as `this`
//   Runtime.releaseObject       -> drop the object instead of leaking it for the attachment
//
// The isolated world is per document and cheap; the main world never gains a global.

export const MAIN_WORLD_NAME_PREFIX_V1 = "rotom-devtools-main";

/** Unique per call so two evaluates cannot share a world (and a stale contextId). */
export function mainWorldNameV1(random) {
	const draw = typeof random === "function" ? random : Math.random;
	const token = Math.floor(draw() * 0x1_0000_0000).toString(16).padStart(8, "0");
	return `${MAIN_WORLD_NAME_PREFIX_V1}-${token}`;
}

/**
 * Run `expression` in the frame's main world. `command(method, parameters)` performs one
 * bounded CDP command and throws on failure; the module owns only the sequence and the
 * cleanup contract.
 */
export async function evaluateInMainWorldV1({ command, expression, worldName, returnByValue = true, awaitPromise = true }) {
	if (typeof command !== "function") throw new Error("devtools command channel unavailable");
	if (typeof expression !== "string" || expression.length === 0) throw new Error("devtools expression invalid");
	const name = typeof worldName === "string" && worldName.length > 0 ? worldName : mainWorldNameV1();
	const tree = await command("Page.getFrameTree");
	const frameId = tree?.frameTree?.frame?.id;
	if (typeof frameId !== "string") throw new Error("devtools frame unavailable");
	const created = await command("Page.createIsolatedWorld", { frameId, worldName: name });
	const isolatedContextId = created?.executionContextId;
	if (!Number.isSafeInteger(isolatedContextId) || isolatedContextId < 1) throw new Error("devtools isolated world unavailable");
	const isolated = await command("Runtime.evaluate", { expression: "document", contextId: isolatedContextId, returnByValue: false, generatePreview: false });
	const isolatedObjectId = isolated?.result?.objectId;
	if (typeof isolatedObjectId !== "string") throw new Error("devtools document unavailable");
	let backendNodeId;
	try {
		const described = await command("DOM.describeNode", { objectId: isolatedObjectId, depth: 0 });
		backendNodeId = described?.node?.backendNodeId;
	}
	finally {
		// The isolated document handle has done its job; a DOM identity is enough below.
		try { await command("Runtime.releaseObject", { objectId: isolatedObjectId }); } catch { /* already gone */ }
	}
	if (!Number.isSafeInteger(backendNodeId) || backendNodeId < 1) throw new Error("devtools document identity unavailable");
	// No executionContextId: the node's own frame main world is the default resolution.
	const resolved = await command("DOM.resolveNode", { backendNodeId });
	const objectId = resolved?.object?.objectId;
	if (typeof objectId !== "string") throw new Error("devtools main world object unavailable");
	try {
		const called = await command("Runtime.callFunctionOn", {
			objectId,
			// A function body, not a statement list: the caller's expression keeps its
			// expression semantics (`await fetch(...)`, `({a:1})`) instead of becoming a block.
			functionDeclaration: `function(){ return (${expression}\n); }`,
			returnByValue,
			awaitPromise,
			generatePreview: false,
			userGesture: false,
		});
		return called ?? {};
	}
	finally {
		// Best effort: a released object cannot pin the page's document for the attachment.
		try { await command("Runtime.releaseObject", { objectId }); } catch { /* already gone */ }
	}
}