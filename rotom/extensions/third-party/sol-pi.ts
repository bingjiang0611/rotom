import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, findConfigPath, loadSolPiConfig, type SolPiConfig } from "./node_modules/sol-pi/src/sol-pi/config.ts";

/**
 * rotom's default when the user has no SoL-Pi config file. It enables Action Fusion,
 * Observation Pack, and Compaction Offload while keeping Evidence-Preserving Reducer
 * and Online Context Compact off by default. An existing file replaces these defaults;
 * explicit ROTOM_EVIDENCE_REDUCER and ROTOM_COMPACTION_OFFLOAD overrides apply last.
 */
export const ROTOM_SOL_PI_DEFAULT_CONFIG: SolPiConfig = Object.freeze({
	...DEFAULT_CONFIG,
	actionFusion: true,
	observationPack: true,
	evidencePreservingReducer: false,
	compactionOffload: true,
});

const COPY = {
	requiresObservationPack: "[rotom] ROTOM_COMPACTION_OFFLOAD=1 requires Observation Pack; compaction offload remains disabled",
	invalidOverride: "[rotom] ROTOM_COMPACTION_OFFLOAD must be 1 or 0; ignoring invalid value",
	invalidReducerOverride: "[rotom] ROTOM_EVIDENCE_REDUCER must be 1 or 0; ignoring invalid value",
};

/** `ROTOM_EVIDENCE_REDUCER=0|1` switches only the Reducer, over the default or a config file. */
function withReducerOverride(config: SolPiConfig): SolPiConfig {
	const override = process.env.ROTOM_EVIDENCE_REDUCER;
	if (override === undefined || override === "") return config;
	if (override === "0" || override === "1") return Object.freeze({ ...config, evidencePreservingReducer: override === "1" });
	console.error(COPY.invalidReducerOverride);
	return config;
}

export function loadRotomSolPiConfig(ctx: ExtensionContext, agentDir = getAgentDir()): SolPiConfig {
	const allowProjectConfig = ctx.isProjectTrusted();
	const config = withReducerOverride(findConfigPath(ctx.cwd, agentDir, allowProjectConfig) === undefined
		? ROTOM_SOL_PI_DEFAULT_CONFIG
		: loadSolPiConfig(ctx.cwd, agentDir, allowProjectConfig));
	const override = process.env.ROTOM_COMPACTION_OFFLOAD;
	if (override === undefined || override === "") return config;
	if (override === "0") return Object.freeze({ ...config, compactionOffload: false });
	if (override === "1") {
		if (!config.observationPack) console.error(COPY.requiresObservationPack);
		return Object.freeze({ ...config, compactionOffload: config.observationPack });
	}
	console.error(COPY.invalidOverride);
	return config;
}
