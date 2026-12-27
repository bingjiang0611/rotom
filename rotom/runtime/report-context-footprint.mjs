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
// Background (pi-background 0.4.8-rotom.2) adds three model-only tools (job_start,
// job_status, job_stop) and one hand-off guideline on the wrapped bash: +3 tools,
// +1,237 normalized schema bytes and +981 guideline bytes (down from 2,783 in .rotom.0/.1
// after trimming job_start and bash guidelines by 64.7%), measured on default SDK smoke
// against ROTOM_BACKGROUND=0 on the same checkout.
const BACKGROUND_FOOTPRINT = { activeToolCount: 3, activeToolSchemaBytes: 1_237, activeToolGuidelineBytes: 981 };
const TASKLIST_FOOTPRINT = { activeToolCount: 1, activeToolSchemaBytes: 558, activeToolGuidelineBytes: 2 };
export const CURRENT_RUNTIME_CONTEXT_CONTRACT_V1 = {
	// Harness unhobbling (2026-12-14):
	// - 11 Computer Use tools deferred into `computer_use` group; `browser_inspect`,
	//   `browser_interact` and `browser_execute` stay resident; `search_tools` updated truthfully and marked model-only.
	// - 4 `goal_*` tools (`@narumitw/pi-goal@0.54.4-rotom.12`) gated via `defaultActive: false`
	//   until `/goal` activates.
	// - `subagent_supervisor` included in deferred `subagent` group so real sessions do not leak it.
	// - `pi-background@0.4.8-rotom.2` trims job_start and wrapped bash guidelines (-1,802 JSON bytes).
	// - `sol-pi@0.1.1-rotom.9` clarifies synchronous foreground `then_run` in edit/write schemas.
	// - Browser review fixes replace the inline `browser_execute` actions array with the full
	//   batch schema and drop the stale `browser_inspect` requestId field; read/write and then_run
	//   schema trims offset part of that growth, net +85 normalized schema bytes on all three surfaces.
	// Pi 1.12.0 adds 166 UTF-8 bytes to the Codemode description explaining which
	// sandbox APIs are unavailable. Verified on default, full and scoped full SDK smoke.
	// Measured on real default SDK smoke (omitting explicit `tools` allowlist to match launcher):
	// 15 active tools, 25_173 normalized schema bytes, 9_614 guideline bytes.
	// Static bytes are not provider tokens.
	activeToolCount: 15,
	activeToolSchemaBytes: 25_173,
	activeToolGuidelineBytes: 9_614,
	schemaPathNormalization: "Codemode documentation path -> <pi-docs>/codemode.md; current measurements remain raw bytes",
	note: "The default product surface keeps core (edit/write from bundled SoL-Pi Action Fusion), SoL-Pi obs_recall, Codemode, Ask, Browser relay (browser_inspect, browser_interact, browser_execute), Context Layers (context_recall), Background job tools (job_start, job_status, job_stop), and search_tools active while deferring Computer Use, Computer Use administration, Subagent (including subagent_supervisor) and Browser Devtools, and gating the four Goal tools behind /goal activation (defaultActive: false). Measured static bytes are not provider tokens.",
};

export const FULL_TOOL_CONTEXT_CONTRACT_V1 = {
	// Harness unhobbling (2026-12-14): ROTOM_DEFERRED_TOOLS=0 activates all deferred groups
	// (including session-start `subagent_supervisor` now that smoke omits the artificial `tools`
	// allowlist), while the 4 `goal_*` tools remain gated behind `/goal` (`defaultActive: false`):
	// 34 active tools, 52_130 normalized schema bytes, 14_365 guideline bytes.
	activeToolCount: 34,
	activeToolSchemaBytes: 52_130,
	activeToolGuidelineBytes: 14_365,
	schemaPathNormalization: CURRENT_RUNTIME_CONTEXT_CONTRACT_V1.schemaPathNormalization,
	note: "ROTOM_DEFERRED_TOOLS=0 restores the reviewed full startup surface for all deferred capability groups alongside Context Layers and Background job tools, while Goal tools remain gated via defaultActive: false until /goal activates. These are static bytes, not provider tokens. Retired capabilities stay absent even with deferred loading disabled.",
};

// Measured with an initialized isolated owned-process-groups-v2 store.
export const SCOPED_FULL_TOOL_CONTEXT_CONTRACT_V1 = {
	...FULL_TOOL_CONTEXT_CONTRACT_V1,
	activeToolSchemaBytes: 51_354,
	activeToolGuidelineBytes: 15_000,
	note: "Full startup surface under the product owned-process-groups-v2 Subagent scope, with Goal tools gated until /goal activates. Static bytes, not provider tokens.",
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
	const mode = runtime.mode ?? "print";
	const tasklistActive = mode === "tui" && runtime.tasklistEnabled !== false;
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
	if (tasklistActive) selectedRuntimeContract = {
		...selectedRuntimeContract,
		activeToolCount: selectedRuntimeContract.activeToolCount + TASKLIST_FOOTPRINT.activeToolCount,
		activeToolSchemaBytes: selectedRuntimeContract.activeToolSchemaBytes + TASKLIST_FOOTPRINT.activeToolSchemaBytes,
		activeToolGuidelineBytes: selectedRuntimeContract.activeToolGuidelineBytes + TASKLIST_FOOTPRINT.activeToolGuidelineBytes,
		note: `${selectedRuntimeContract.note} TUI adds the model-only Task List tool.`,
	};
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
		mode,
		tasklistActive,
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
