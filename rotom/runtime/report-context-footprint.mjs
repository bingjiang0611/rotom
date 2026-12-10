#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const REFERENCE_CONTEXT_FOOTPRINT_V1 = {
	gitHead: "97077bed223a1892aae93151c39d9d9fc3868900",
	activeToolCount: 44,
	activeToolSchemaBytes: 62_014,
	activeToolGuidelineBytes: 18_847,
	referenceSystemPromptBytes: 27_314,
};

// Shared Codemode description: +164 UTF-8 bytes for the Pi 1.1 async/output
// guidance; Pi 1.1.0-rotom.2 restores upstream classifier wording (-2 vs the
// former image-only wording). Optional compact shell output adds
// 352 schema bytes and 227 guideline bytes, measured on default/full/scoped SDK smoke.
// The Codemode guideline that scripts call only Codemode-callable tools adds
// 167 guideline bytes, measured on default/full/scoped SDK smoke.
// Pi 1.3.0 states that a tool declaring an object result resolves on failure
// too (+115 schema bytes); measured against the 1.1.0-rotom.2 runtime with the
// same extensions on default and full SDK smoke, after path normalization.
// The full/scoped contracts also absorb the -202 bytes from the shortened
// Subagent descriptions (32029b3), which only changed the deferred group.
// Bundled SoL-Pi defaults (Action Fusion + Observation Pack) add obs_recall
// (+1 tool, 320 schema bytes, 2 guideline bytes) and replace the builtin
// edit/write schemas (+923 schema bytes), +1,243 normalized schema bytes in
// total on default/full/scoped SDK smoke.
// Context Layers adds one model-only retrieval tool: 823 schema bytes and 249
// guideline bytes (measured after the W1 slimming removed context_status and
// context_compress: -2 tools, -1,251 schema bytes, -349 guideline bytes on the
// default surface; the full and scoped contracts carry the same tool text and
// move by the same delta).
// The cross-agent transfer operation (browser T2) adds one prompt guideline and a
// `toAgentId` parameter: +123 guideline bytes and +154 normalized schema bytes on
// every surface that carries the browser tools. Measured, not estimated per call.
// The `placement` open value (browser T6) adds +71 normalized schema bytes and +64
// guideline bytes. Re-measured on the default surface and on ROTOM_DEFERRED_TOOLS=0
// (38 907 schema); the full and scoped contracts carry the same browser tool text,
// so both move by the same delta.
// Preserve this checkout's Subagent contract; these are bytes, not provider tokens.
// Clean-main integration remeasurement: main's saved current contracts had already
// drifted before the CU replay. Actual pinned main: default 31_448 schema bytes;
// full 47_546 / owned full 46_770, both 33 tools. CU adds only act_ui.open (+272)
// and the deferred cu_session target fields (+541); guideline bytes do not grow.
// See docs/agent/computer-use-v2/STATUS-4-main-candidate.md. The historical
// REFERENCE_CONTEXT_FOOTPRINT_V1 stays immutable; the exact-equality gate stays strict.
// Pi 1.5.2 merges the builtin edit tool's four prompt guidelines into two with the same
// rules (exact/unique/non-overlapping matches, one call per file): -250 guideline bytes on
// every surface that carries edit. Measured on the default, ROTOM_DEFERRED_TOOLS=0 and
// owned-process-groups-v2 SDK smoke against 1.4.0-rotom.4 on the same checkout; tool count
// and normalized schema bytes are unchanged on all three.
const CONTEXT_LAYERS_FOOTPRINT = { activeToolCount: 1, activeToolSchemaBytes: 823, activeToolGuidelineBytes: 249 };
// Background (pi-background 0.4.8-rotom.0) adds three model-only tools (job_start,
// job_status, job_stop) and one hand-off guideline on the wrapped bash: +3 tools,
// +1,237 normalized schema bytes and +2,783 guideline bytes, measured on the default
// and ROTOM_DEFERRED_TOOLS=0 SDK smoke against ROTOM_BACKGROUND=0 on the same
// checkout. Most of the guideline bytes are upstream's routing advice for job_start.
// The scoped contract takes the same delta without a scoped measurement: that smoke
// needs the Subagent supervisor's owned-process-groups-v2 marker, absent offline.
const BACKGROUND_FOOTPRINT = { activeToolCount: 3, activeToolSchemaBytes: 1_237, activeToolGuidelineBytes: 2_783 };
export const CURRENT_RUNTIME_CONTEXT_CONTRACT_V1 = {
	// Browser M1 (protocol revision 22) adds the `force` escape hatch to the single call and
	// to the repeated batch step schema, plus the one hit-test guideline the model needs to
	// read a clean refusal instead of a broken click: +318 normalized schema bytes and +164
	// guideline bytes, measured on the default deferred surface.
	// Four stable Goal schemas, including optional continuation and the optional
	// needs_user_decision blocker field. Measured by real SDK smoke, including the
	// shared Browser expectation enum and operation parameter requirements; static
	// bytes are not provider tokens.
	activeToolCount: 29,
	// +304 schema bytes for the `navigate` operation and `history: back|forward|reload`
	// (browser-parallel T12), +421 for `console` and its filters (T13), then +419 for
	// `network` with `failedOnly` and `resourceType` (T14), the 62-value key whitelist plus
	// `modifiers` (T15), pointer actions and `dropRef` (T16), the `upload` action with
	// `paths` (T17), `dialog` with `accept`/`promptText` (T18), the `actions` step
	// schema for batches (T19), then +12 for the `downloads` operation value (T22), all in
	// browser-parallel M3/M4. Guidelines stay effectively flat: every one of these
	// operations is described by its schema, not by prose.
	// M2/M3 human work (2026-12-04): `request_human` adds one operation value, the
	// `reason` parameter and one guideline line telling the model that `continue` is a
	// decision rather than proof the page moved on: +155 normalized schema bytes (+260 raw;
	// the path-overhead subtraction grows too) and +265 guideline bytes, measured
	// 32_193 / 10_118 on the default deferred surface.
	// M2 snapshot extras (2026-12-04): `scope`/`diff`/`context` add three optional parameters
	// and one guideline line, since a narrowed read that hides its omissions or a delta without
	// a baseline would each be read as a complete page: +502 normalized schema and +206
	// guideline bytes, measured 32_695 / 10_324.
	// M2 human input (2026-12-04): one optional boolean on `browser_interact` so a caller can
	// ask for person-like motion (and be told it costs time), default off: +211 normalized
	// schema bytes, measured 32_906 / 10_324.
	// Background (2026-12-07): +3 tools, +1,237 schema, +2,783 guideline bytes (BACKGROUND_FOOTPRINT).
	// Pi 1.9.0 (2026-12-10): upstream's shorter codemode description (the callable tools move to a
	// `codemode` system prompt section) and the fork's reworded direct-call guideline: codemode alone
	// moves, -187 normalized schema (-218 raw) and -5 guideline bytes, measured 33_956 / 13_102.
	activeToolSchemaBytes: 33_956,
	activeToolGuidelineBytes: 13_102,
	schemaPathNormalization: "Codemode documentation path -> <pi-docs>/codemode.md; current measurements remain raw bytes",
	note: "The default product surface keeps core (edit/write from bundled SoL-Pi Action Fusion), SoL-Pi obs_recall, Codemode, Ask, Browser/Computer Use, the four stable Goal schemas, Context Layers, Background job tools, and search_tools active while deferring Computer Use administration, Subagent and Browser Devtools. Visible Goal schemas do not authorize Goal execution without an active Goal. Guideline bytes include the product's observe_ui/read_text/act_ui/wait_for/search_ui contract guidelines, which state the real per-call focus scope, condition combinations, observe-first requirement, untrusted status of observed screen text, structured-interface-first routing, and the dispatch-versus-effect evidence ladder of the Computer Use package, plus the browser relay's ref-bound Enter/Tab/Escape keypress, target-state/page-alert evidence and no-replay boundary for unknown writes. Includes Relay-first launch_browser fallback metadata, HTTP-only local-page guidance, isolated-login disclosure and pre-dispatch/no-replay boundaries; measured static bytes are not provider tokens.",
};

export const FULL_TOOL_CONTEXT_CONTRACT_V1 = {
	activeToolCount: 36,
	// Same browser delta as the default surface (+502 normalized schema, +206 guideline,
	// cumulative from M2/M3 to the 2026-12-04 snapshot extras); the full surface carries
	// identical browser tool metadata, so it moves by that: 49_343 / 12_240, plus the same
	// +211 for human input: 49_554 / 12_240.
	// Background (2026-12-07): the same BACKGROUND_FOOTPRINT delta: 50_791 / 15_023.
	// Pi 1.9.0 (2026-12-10): the same codemode delta as the default surface (-187 / -5), measured
	// as the difference between the 1.8.0 and 1.9.0 runtimes on this surface: 50_604 / 15_018.
	activeToolSchemaBytes: 50_604,
	activeToolGuidelineBytes: 15_018,
	schemaPathNormalization: CURRENT_RUNTIME_CONTEXT_CONTRACT_V1.schemaPathNormalization,
	note: "ROTOM_DEFERRED_TOOLS=0 restores the reviewed full startup surface for retained product tools, including the four stable Goal schemas, Context Layers and Background job tools. This contract is for an unscoped maintenance load; Measured with the Browser keypress schema, Relay-first isolated-browser fallback metadata and compact descriptions, after removing the enterprise platform extensions and bundled skills; the default deferred surface routes Computer Use administration, Subagent and Browser Devtools on demand. These are static bytes, not provider tokens. Retired capabilities stay absent even with deferred loading disabled.",
};

// Measured with pi-subagents .4: product-owned descriptions/guidelines replace
// inherited metadata; scoped schemas omit unavailable fields. Not token savings.
// The scoped surface still could not be re-measured locally this round (its owned marker
// lives in a per-uid temp path), so the browser M1 delta is carried from the directly
// measured full surface: the browser tool text is identical on both.
export const SCOPED_FULL_TOOL_CONTEXT_CONTRACT_V1 = {
	...FULL_TOOL_CONTEXT_CONTRACT_V1,
	// Pi 1.9.0: the codemode delta carried from the full surface (-187 / -5).
	activeToolSchemaBytes: 49_828,
	activeToolGuidelineBytes: 15_653,
	note: "Full startup surface under the product owned-process-groups-v2 Subagent scope, with four stable Goal schemas. Static bytes, not provider tokens.",
};

function runSmoke(piExecutable, agentDir) {
	const started = performance.now();
	const result = spawnSync(process.execPath, [resolve(agentDir, "runtime/smoke-runtime.mjs"), piExecutable, agentDir], {
		cwd: resolve(agentDir, ".."),
		encoding: "utf8",
		timeout: 300_000,
		maxBuffer: 8 * 1024 * 1024,
		env: process.env,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`runtime smoke failed (${result.status}): ${result.stderr || result.stdout}`);
	return { elapsedMs: performance.now() - started, result: JSON.parse(result.stdout.trim()) };
}

export function gitIdentity(agentDir) {
	const repository = resolve(agentDir, "..");
	const git = (...args) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
	const head = git("rev-parse", "HEAD");
	const probe = spawnSync("git", ["-C", repository, "rev-parse", "--verify", "--quiet", `${REFERENCE_CONTEXT_FOOTPRINT_V1.gitHead}^{commit}`], { encoding: "utf8" });
	if (probe.error) throw probe.error;
	if (probe.status !== 0 && probe.status !== 1) throw new Error("Cannot inspect reference commit availability");
	const referenceCommitAvailable = probe.status === 0;
	// A clean release repository deliberately has no private maintenance history.
	// Keep the saved measurement, but do not invent an empty historical diff.
	const referenceChangedFiles = referenceCommitAvailable ? git("diff", "--name-only", `${REFERENCE_CONTEXT_FOOTPRINT_V1.gitHead}..${head}`).split("\n").filter(Boolean) : null;
	return { head, branch: git("branch", "--show-current") || null, dirty: git("status", "--porcelain=v1").length > 0, referenceCommitAvailable, referenceChangedFiles };
}

export function buildContextFootprintReport({ runtime, identity, elapsedMs }) {
	const footprint = runtime.contextFootprint;
	const deferredToolsEnabled = runtime.deferredToolsEnabled === true;
	const contextLayersEnabled = runtime.contextLayersEnabled !== false;
	const backgroundEnabled = runtime.backgroundEnabled !== false;
	let selectedRuntimeContract = deferredToolsEnabled ? CURRENT_RUNTIME_CONTEXT_CONTRACT_V1 : runtime.subagentExecutionScope === "owned-process-groups-v2" ? SCOPED_FULL_TOOL_CONTEXT_CONTRACT_V1 : FULL_TOOL_CONTEXT_CONTRACT_V1;
	// Only an explicit opt-out selects the smaller contract. Inferring it from
	// missing tools would conceal a broken default-enabled registration.
	const without = (contract, footprint, name) => ({ ...contract,
		activeToolCount: contract.activeToolCount - footprint.activeToolCount,
		activeToolSchemaBytes: contract.activeToolSchemaBytes - footprint.activeToolSchemaBytes,
		activeToolGuidelineBytes: contract.activeToolGuidelineBytes - footprint.activeToolGuidelineBytes,
		note: `${contract.note} ${name} explicitly disabled; its measured tool metadata is excluded.`,
	});
	if (!contextLayersEnabled) selectedRuntimeContract = without(selectedRuntimeContract, CONTEXT_LAYERS_FOOTPRINT, "Context Layers");
	if (!backgroundEnabled) selectedRuntimeContract = without(selectedRuntimeContract, BACKGROUND_FOOTPRINT, "Background");
	const normalizedToolSchemaBytes = footprint.activeToolSchemaBytes - (runtime.toolSchemaPathOverheadBytes ?? 0);
	const contract = {
		activeToolCount: footprint.activeToolCount === selectedRuntimeContract.activeToolCount,
		activeToolSchemaBytes: normalizedToolSchemaBytes === selectedRuntimeContract.activeToolSchemaBytes,
		activeToolGuidelineBytes: footprint.activeToolGuidelineBytes === selectedRuntimeContract.activeToolGuidelineBytes,
	};
	const runtimeContractGate = contract.activeToolCount && contract.activeToolSchemaBytes && contract.activeToolGuidelineBytes ? "PASS" : "REGRESSION";
	const matchesReference = footprint.activeToolCount === REFERENCE_CONTEXT_FOOTPRINT_V1.activeToolCount
		&& footprint.activeToolSchemaBytes === REFERENCE_CONTEXT_FOOTPRINT_V1.activeToolSchemaBytes
		&& footprint.activeToolGuidelineBytes === REFERENCE_CONTEXT_FOOTPRINT_V1.activeToolGuidelineBytes;
	const referenceObservationGate = runtimeContractGate === "REGRESSION" ? "REGRESSION" : matchesReference ? "PASS" : "DRIFT";
	return {
		schema: "dev-agent-context-footprint-report/v3",
		identity,
		measurement: { realModelCalls: 0, fauxProviderCalls: runtime.fauxProviderCalls ?? null, networkRequired: false, providerExactTokens: false, elapsedMs, normalizedToolSchemaBytes },
		referenceObservation: REFERENCE_CONTEXT_FOOTPRINT_V1,
		deferredToolsEnabled,
		contextLayersEnabled,
		backgroundEnabled,
		runtimeContract: selectedRuntimeContract,
		referenceDifference: {
			systemPromptBytes: footprint.systemPromptBytes - REFERENCE_CONTEXT_FOOTPRINT_V1.referenceSystemPromptBytes,
			activeToolCount: footprint.activeToolCount - REFERENCE_CONTEXT_FOOTPRINT_V1.activeToolCount,
			activeToolSchemaBytes: footprint.activeToolSchemaBytes - REFERENCE_CONTEXT_FOOTPRINT_V1.activeToolSchemaBytes,
			activeToolGuidelineBytes: footprint.activeToolGuidelineBytes - REFERENCE_CONTEXT_FOOTPRINT_V1.activeToolGuidelineBytes,
			note: "The saved reference is immutable. System-prompt bytes vary with absolute path length; Pi/runtime and guideline changes remain explicit drift against that reference.",
		},
		contract,
		runtimeContractGate,
		referenceObservationGate,
		current: footprint,
		deterministicGate: runtimeContractGate,
	};
}

async function main() {
	const [piExecutable, agentDirInput] = process.argv.slice(2);
	if (!piExecutable || !agentDirInput) throw new Error("usage: report-context-footprint.mjs <pi-executable> <agent-dir>");
	if (!isAbsolute(piExecutable)) throw new Error("pi executable must be absolute");
	const agentDir = resolve(agentDirInput);
	const started = performance.now();
	const runtime = runSmoke(piExecutable, agentDir);
	const report = buildContextFootprintReport({ runtime: runtime.result, identity: { git: gitIdentity(agentDir), pi: { executable: piExecutable, version: runtime.result.version } }, elapsedMs: performance.now() - started });
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	if (report.deterministicGate !== "PASS") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	main().catch((error) => {
		process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
