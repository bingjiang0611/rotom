/**
 * The gate manifest: which cases the gate holds, how one case is identified with its env names,
 * and which models the loop is authorized to run them on. Kept apart from `gate.ts`, which runs
 * the cases and judges the verdict, so the manifest rules can be read and tested without the
 * runner.
 *
 * A case records one reproduction per model: a verdict on one model says nothing about another.
 */
export const GATE_SCHEMA = "rotom-loop-gate/v1";

export type GateModel = { provider: string; model: string };

/**
 * Reproduction evidence is recorded per model: whether a case discriminates on `qoder/dfmodel`
 * says nothing about `openai-codex/gpt-6.2-astra`. Each model the loop is authorized to run gets
 * its own record; records for models that are no longer authorized stay as history.
 * `not-reproduced` means the frozen baseline no longer fails the case on that model, so it
 * cannot show improvement there and needs a new case; `flaky-candidate` is a case that fails on
 * the frozen baseline, but below the admission rule, so it may only be pooled with more samples
 * before it decides anything.
 */
export type ReproductionRecord = { model: string; verdict: ReproductionVerdict; detail: string };

export type GateCase = {
	/** Suite file relative to the evals package. */
	suite: string;
	caseId: string;
	/** `reproduced`: failed on a frozen baseline; `control`: guards against over-correction. */
	role: "reproduced" | "control";
	enableEnv: string;
	caseEnv: string;
	repeatsEnv: string;
	/** Ledger entry that admitted this case. */
	ledger: string;
	/** Overrides the manifest model for this case; absent means the manifest default. */
	model?: GateModel;
	/** Overrides the manifest repeats for this case; `--repeats` still overrides every case. */
	repeats?: number;
	/**
	 * A holdout case restates another case's mechanism in different words and fixtures. It is
	 * never run while a fix is being tuned, only with `--holdout` at the judging round, and it
	 * is reported next to the verdict instead of deciding it.
	 */
	split?: "holdout";
	/** The tuned case a holdout restates. Required for a holdout, refused otherwise. */
	variantOf?: string;
	reproduction?: ReproductionRecord[];
};

export const REPRODUCTION_VERDICTS = ["reproduced", "not-reproduced", "flaky-candidate"] as const;
export type ReproductionVerdict = (typeof REPRODUCTION_VERDICTS)[number];

export type GateManifest = {
	schema: typeof GATE_SCHEMA;
	model: { provider: string; model: string };
	repeats: number;
	cases: GateCase[];
	/**
	 * Replay cases (`loop replay-gate`) are registered here by id and a de-identified mechanism
	 * only. The incident, the check and the session branch live in `~/.rotom/loop/replay-cases/`,
	 * because they quote a real session.
	 */
	replays?: { id: string; kind: "replay"; mechanism: string }[];
};

const ENV_NAME = /^ROTOM_EVAL_[A-Z0-9_]+$/u;

function validModel(value: unknown): value is GateModel {
	if (typeof value !== "object" || value === null) return false;
	const { provider, model } = value as { provider?: unknown; model?: unknown };
	return typeof provider === "string" && provider.trim() !== "" && typeof model === "string" && model.trim() !== "";
}

/** The model this case runs on: its own override, else the manifest default. */
export function effectiveModel(item: GateCase, manifest: Pick<GateManifest, "model">): GateModel {
	return item.model ?? manifest.model;
}

/**
 * Models the loop may run a gate case on. 2026-11-25 restricted the loop to `qoder/dfmodel`;
 * 2026-12-12 the user authorized `openai-codex/gpt-6.2-astra` for gate and synthetic-case
 * calibration only (de-identified fixtures and product prompts, no session replay, no triage).
 * Every other `openai-codex` model stays barred. Evidence from one model says nothing about
 * another, so the allowlist is checked here rather than left to the manifest's author.
 */
export const LOOP_MODELS: readonly string[] = ["qoder/dfmodel", "openai-codex/gpt-6.2-astra"];

/** Cases the loop is not authorized to run, as `caseId on provider/model`; empty when all are allowed. */
export function unauthorizedModels(manifest: GateManifest): string[] {
	return manifest.cases
		.map((item) => ({ caseId: item.caseId, model: effectiveModel(item, manifest) }))
		.filter(({ model }) => !LOOP_MODELS.includes(`${model.provider}/${model.model}`))
		.map(({ caseId, model }) => `${caseId} on ${model.provider}/${model.model}`);
}

export function parseGateManifest(text: string): GateManifest {
	const value = JSON.parse(text) as Partial<GateManifest>;
	if (value.schema !== GATE_SCHEMA) throw new Error(`gate manifest schema must be ${GATE_SCHEMA}`);
	if (!validModel(value.model)) throw new Error("gate manifest needs model.provider and model.model");
	if (!Number.isSafeInteger(value.repeats) || (value.repeats as number) < 1 || (value.repeats as number) > 5) throw new Error("gate repeats must be an integer from 1 to 5");
	if (!Array.isArray(value.cases) || value.cases.length === 0) throw new Error("gate manifest needs at least one case");
	const seen = new Set<string>();
	for (const item of value.cases) {
		if (!item || typeof item.suite !== "string" || !/^cases\/[\w.-]+\.eval\.ts$/u.test(item.suite)) throw new Error("gate case suite must be cases/<name>.eval.ts");
		if (typeof item.caseId !== "string" || !item.caseId) throw new Error("gate case needs caseId");
		if (item.role !== "reproduced" && item.role !== "control") throw new Error(`gate case ${item.caseId} role must be reproduced or control`);
		for (const name of [item.enableEnv, item.caseEnv, item.repeatsEnv]) if (typeof name !== "string" || !ENV_NAME.test(name)) throw new Error(`gate case ${item.caseId} has an invalid env name`);
		if (typeof item.ledger !== "string" || !item.ledger) throw new Error(`gate case ${item.caseId} must cite a ledger entry`);
		if (item.model !== undefined && !validModel(item.model)) throw new Error(`gate case ${item.caseId} model must have provider and model`);
		if (item.repeats !== undefined && (!Number.isSafeInteger(item.repeats) || item.repeats < 1 || item.repeats > 5)) throw new Error(`gate case ${item.caseId} repeats must be an integer from 1 to 5`);
		if (item.split !== undefined && item.split !== "holdout") throw new Error(`gate case ${item.caseId} split must be holdout or absent`);
		if ((item.split === "holdout") !== (typeof item.variantOf === "string" && item.variantOf !== "")) throw new Error(`gate case ${item.caseId}: a holdout names the case it restates in variantOf, and only a holdout does`);
		if (item.reproduction !== undefined) {
			if (!Array.isArray(item.reproduction)) throw new Error(`gate case ${item.caseId} reproduction must be a list, one record per model`);
			const models = new Set<string>();
			for (const reproduction of item.reproduction as Partial<ReproductionRecord>[]) {
				if (typeof reproduction !== "object" || reproduction === null) throw new Error(`gate case ${item.caseId} reproduction record must be an object`);
				const record = reproduction as { model?: unknown; detail?: unknown; verdict?: unknown };
				for (const field of ["model", "detail"] as const) {
					const value = record[field];
					if (typeof value !== "string" || !value.trim()) throw new Error(`gate case ${item.caseId} reproduction.${field} is required`);
				}
				if (!REPRODUCTION_VERDICTS.includes(record.verdict as ReproductionVerdict)) throw new Error(`gate case ${item.caseId} reproduction.verdict must be ${REPRODUCTION_VERDICTS.join(", ")}`);
				const model = record.model as string;
				if (models.has(model)) throw new Error(`gate case ${item.caseId} records reproduction twice for ${model}`);
				models.add(model);
			}
		}
		// A case runs on one model. Evidence from another model does not admit it, so the record
		// for the model this case actually runs on has to exist before the gate may run it.
		const runModel = effectiveModel(item, value as GateManifest);
		const runModelKey = `${runModel.provider}/${runModel.model}`;
		if (!(item.reproduction ?? []).some((record) => record.model === runModelKey)) throw new Error(`gate case ${item.caseId} has no reproduction record for its run model ${runModelKey}`);
		const key = `${item.suite}#${item.caseId}`;
		if (seen.has(key)) throw new Error(`duplicate gate case ${key}`);
		seen.add(key);
	}
	// A holdout cannot stand in for the tuned case: it is skipped by default, so a manifest
	// holding only holdouts would gate nothing.
	const tuned = value.cases.filter((item) => item.split !== "holdout");
	if (!tuned.some((item) => item.role === "reproduced")) throw new Error("gate manifest needs at least one reproduced case");
	for (const item of value.cases) if (item.split === "holdout" && !tuned.some((other) => other.caseId === item.variantOf)) throw new Error(`gate case ${item.caseId} variantOf must name a case that is not itself a holdout`);
	if (value.replays !== undefined) {
		if (!Array.isArray(value.replays) || value.replays.length === 0) throw new Error("gate manifest replays must be a non-empty list");
		const ids = new Set<string>();
		for (const item of value.replays as { id?: unknown; kind?: unknown; mechanism?: unknown }[]) {
			if (typeof item.id !== "string" || !/^[a-z0-9][a-z0-9-]{2,60}$/u.test(item.id)) throw new Error("gate replay case id must be a slug");
			if (ids.has(item.id)) throw new Error(`duplicate gate replay case ${item.id}`);
			ids.add(item.id);
			if (item.kind !== "replay") throw new Error(`gate replay case ${item.id} kind must be replay`);
			if (typeof item.mechanism !== "string" || !item.mechanism.trim()) throw new Error(`gate replay case ${item.id} needs a mechanism summary`);
			if (/\/Users\/|\/home\/|\.rotom/u.test(item.mechanism)) throw new Error(`gate replay case ${item.id} mechanism must not carry a local path`);
		}
	}
	return value as GateManifest;
}
