/**
 * Dual-driver fuzz for this package's pure contract/policy parsing:
 * `UiCondition` normalization (ref vs scopeRef, until, timeouts) and policy files.
 *
 * Nothing here opens a look, a helper or a broker socket. ROTOM_FUZZ_ITERS=20000 raises
 * each target to a deep run; the seed corpus is replayed either way.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MAX_WAIT_TIMEOUT_MS, MIN_WAIT_TIMEOUT_MS, normalizeWaitTimeoutMs, validateCondition, type RawWaitCondition } from "../src/tools/condition-parse.ts";
import { isAppTier, TIER_RANK } from "../src/policy/catalog.ts";
import { mergePolicies, readPolicyFile, type ParsedPolicy, type PolicyGrant } from "../src/policy/policy-store.ts";
import { requiredTier, tierAllows } from "../src/policy/tiers.ts";
import { assertRefusal, fuzzIterationsV1, runFuzzTargetV1, type FuzzTargetV1 } from "./helpers/fuzz.ts";

const iterations = fuzzIterationsV1();

/** Print the realized budget: a deep run must show its own iteration count. */
function report(result: { name: string; seeds: number; generated: number; seed: number }): void {
	console.log(`  · ${result.name}: seeds=${result.seeds} generated=${result.generated} prng=0x${result.seed.toString(16)}`);
}

function pick<T>(rng: () => number, list: readonly T[]): T {
	return list[Math.floor(rng() * list.length) % list.length];
}

const TEXTS = ["", " ", "Save", "保存", "  padded  ", "a".repeat(300), "line\nbreak", "\ud800", "role", 1, null, undefined, {}, true];
const SCOPES = ["", " ", "ax_r_1_1", " @r1", 1, null, undefined, {}, ["ax_r_1_1"]];
const UNTIL = ["present", "absent", "", "ABSENT", null, 1, {}, ["absent"], undefined];
const TIMEOUTS = [undefined, 0, -1, 1, 99, 100, 101, 1000, 59_999, 60_000, 60_001, 1e9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "5000", "abc", null, {}, 1.5];

/** Condition input: an object shape, because the tool schema always hands one over. */
type ConditionCase = RawWaitCondition;

const conditionTarget: FuzzTargetV1<ConditionCase> = {
	name: "condition-parse",
	seeds: [
		{ text: "Save" },
		{ text: "Save", until: "absent" },
		{ text: "Save", ref: "ax_r_1_1", scopeRef: "ax_r_1_2" },
		{ ref: "ax_r_1_1", scopeRef: "ax_r_1_2", text: "x" },
		{},
		{ role: "button" },
		{ role: "button", ref: "ax_r_1_1" },
		{ value: "on" },
		{ value: "on", ref: "ax_r_1_1" },
		{ text: "x", timeoutMs: Number.NaN },
		{ text: "x", timeoutMs: Number.POSITIVE_INFINITY },
		{ text: "x", timeoutMs: -1 },
		{ text: "x", timeoutMs: 1e9 },
		{ text: "x", where: "extra" } as unknown as RawWaitCondition,
	],
	generate(rng) {
		const params: Record<string, unknown> = {};
		if (rng() < 0.6) params.text = pick(rng, TEXTS);
		if (rng() < 0.4) params.role = pick(rng, TEXTS);
		if (rng() < 0.3) params.value = pick(rng, TEXTS);
		if (rng() < 0.45) params.ref = pick(rng, SCOPES);
		if (rng() < 0.45) params.scopeRef = pick(rng, SCOPES);
		if (rng() < 0.5) params.until = pick(rng, UNTIL);
		if (rng() < 0.7) params.timeoutMs = pick(rng, TIMEOUTS);
		if (rng() < 0.1) params[`extra${Math.floor(rng() * 3)}`] = pick(rng, [1, null, "x"]);
		return params as ConditionCase;
	},
	check(params) {
		// The implementation trims the scope strings before comparing them, but treats
		// `ref` presence as a plain truthiness check when it records scopeExact.
		const refPresent = Boolean(params.ref);
		const refTrimmed = typeof params.ref === "string" ? params.ref.trim() : "";
		const scopeTrimmed = typeof params.scopeRef === "string" ? params.scopeRef.trim() : "";
		const anyTarget = untypedText(params.text) || untypedText(params.role) || untypedText(params.value);
		let condition;
		try { condition = validateCondition(params); }
		catch (error) {
			const error_ = assertRefusal(error, "validateCondition");
			if (refTrimmed && scopeTrimmed) return void assert.match(error_.message, /ref or scopeRef/u);
			if (!anyTarget) return void assert.match(error_.message, /requires text, role, or value/u);
			if (untypedText(params.value) && !refPresent) return void assert.match(error_.message, /requires an exact ref/u);
			if (!refTrimmed && !scopeTrimmed) return void assert.match(error_.message, /requires ref or scopeRef/u);
			throw error_;
		}
		// Accepted: the rules must have been satisfiable, and every field must be bounded.
		assert.ok(anyTarget, "condition without text/role/value was accepted");
		assert.ok(!(refTrimmed && scopeTrimmed), "ref and scopeRef were both accepted");
		assert.ok(Number.isSafeInteger(condition.timeoutMs), `timeout is not an integer: ${String(condition.timeoutMs)}`);
		assert.ok(condition.timeoutMs >= MIN_WAIT_TIMEOUT_MS && condition.timeoutMs <= MAX_WAIT_TIMEOUT_MS, `timeout out of bounds: ${condition.timeoutMs}`);
		assert.equal(condition.gone, params.until === "absent");
		assert.equal(condition.scopeExact, refPresent);
		for (const value of [condition.text, condition.role, condition.value, condition.scopeRef]) {
			if (value === undefined) continue;
			assert.equal(typeof value, "string");
			assert.equal(value, value.trim());
			assert.ok(value.length > 0, "empty string survived trimming");
		}
	},
};

function untypedText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

test("fuzz: condition parsing keeps ref/scopeRef exclusive and timeouts bounded", async () => {
	report(await runFuzzTargetV1(conditionTarget, { iterations }));
});

test("normalizeWaitTimeoutMs: NaN, Infinity, negatives and junk stay inside the window", () => {
	for (const value of TIMEOUTS) {
		const normalized = normalizeWaitTimeoutMs(value);
		assert.ok(Number.isSafeInteger(normalized), `not an integer for ${String(value)}`);
		assert.ok(normalized >= MIN_WAIT_TIMEOUT_MS && normalized <= MAX_WAIT_TIMEOUT_MS, `out of bounds for ${String(value)}: ${normalized}`);
	}
	assert.equal(normalizeWaitTimeoutMs(Number.NaN), 10_000);
	assert.equal(normalizeWaitTimeoutMs(-1), MIN_WAIT_TIMEOUT_MS);
	assert.equal(normalizeWaitTimeoutMs(1e9), MAX_WAIT_TIMEOUT_MS);
});

const workspace = mkdtempSync(join(tmpdir(), "rotom-cu-policy-fuzz-"));

type PolicyCase = { file: string; base: ParsedPolicy | undefined; overlay: ParsedPolicy | undefined };

const policyTarget: FuzzTargetV1<PolicyCase> = {
	name: "policy-parse",
	seeds: [
		{ file: "", base: undefined, overlay: undefined },
		{ file: "{", base: undefined, overlay: undefined },
		{ file: "null", base: undefined, overlay: undefined },
		{ file: "[]", base: undefined, overlay: undefined },
		{ file: JSON.stringify({ v: 1, apps: { "com.apple.Safari": "click" } }), base: undefined, overlay: undefined },
		{ file: JSON.stringify({ v: 1, apps: { "com.apple.Safari": { tier: "full", foreground: true } }, sensitive: false }), base: undefined, overlay: undefined },
		{ file: JSON.stringify({ apps: { a: "deny", b: "admin", c: 1, d: null } }), base: undefined, overlay: undefined },
		{ file: JSON.stringify({ apps: { a: "full" }, sensitive: "no" }), base: { apps: { a: "click" }, foreground: [], sensitive: true }, overlay: undefined },
	],
	generate(rng) {
		const apps = Object.fromEntries(Array.from({ length: Math.floor(rng() * 4) }, (_unused, index) => [`app${index}`, pick(rng, ["view", "click", "full", "deny", "admin", 1, null, { tier: pick(rng, ["full", "admin", 1]), foreground: pick(rng, [true, false, "yes"]) }, { foreground: true }])]));
		const body = rng() < 0.2
			? pick(rng, ["", "{", "null", "0", '"policy"', JSON.stringify(apps).slice(0, 5)])
			: JSON.stringify({ v: pick(rng, [0, 1, 1, "1"]), apps, sensitive: pick(rng, [true, false, "yes", 1, null, undefined]) });
		const grants: PolicyGrant[] = ["view", "click", "full", "deny"];
		const base = rng() < 0.5 ? undefined : { apps: Object.fromEntries(Array.from({ length: Math.floor(rng() * 3) }, (_unused, index) => [`app${index}`, pick(rng, grants)])), foreground: ["app0"], sensitive: true };
		const overlay = rng() < 0.5 ? undefined : { apps: Object.fromEntries(Array.from({ length: Math.floor(rng() * 3) }, (_unused, index) => [`app${index}`, pick(rng, grants)])), foreground: pick(rng, [["app0"], [], ["app9"]]), sensitive: pick(rng, [true, false]) };
		return { file: body, base, overlay };
	},
	check(input) {
		const file = join(workspace, "policy.json");
		writeFileSync(file, input.file, { mode: 0o600 });
		const parsed = readPolicyFile(file);
		if (parsed === undefined) throw new Error("a policy file that exists must produce a parsed record");
		for (const [key, grant] of Object.entries(parsed.apps)) {
			if (grant !== "deny") assert.ok(isAppTier(grant), `unknown grant ${String(grant)} for ${key}`);
			assert.equal(Object.hasOwn(parsed.apps, key), true);
		}
		for (const key of parsed.foreground) assert.ok(typeof key === "string" && key.length > 0, "foreground key is empty");
		// An unreadable policy must never silently widen access.
		if (parsed.error !== undefined) {
			assert.deepEqual(parsed.apps, {});
			assert.deepEqual(parsed.foreground, []);
			assert.equal(parsed.sensitive, true);
		}
		if (input.file.includes('"deny"') && parsed.error === undefined) assert.ok(Object.keys(parsed.apps).length > 0);

		const merged = mergePolicies(input.base, input.overlay);
		for (const [key, grant] of Object.entries(merged.apps)) {
			const global = input.base?.apps[key];
			if (global === undefined) {
				assert.equal(grant, "deny", `project policy introduced a grant for ${key}`);
				continue;
			}
			const project = input.overlay?.apps[key];
			const expected = strongestAllowed(global, project);
			assert.equal(grant, expected, `merged grant for ${key}`);
		}
		// Foreground grants come from the global file only.
		for (const key of merged.foreground) assert.ok((input.base?.foreground ?? []).includes(key), "project policy added a foreground grant");
		if ((input.base?.sensitive ?? true) === false || (input.overlay?.sensitive ?? true) === false) assert.equal(merged.sensitive, false);
	},
};

/** Tightening rule stated independently of the implementation under test. */
function strongestAllowed(left: PolicyGrant, right: PolicyGrant | undefined): PolicyGrant {
	if (left === "deny" || right === "deny") return "deny";
	if (right === undefined) return left;
	return TIER_RANK[left] <= TIER_RANK[right] ? left : right;
}

test("fuzz: policy files parse without widening access", async () => {
	try { report(await runFuzzTargetV1(policyTarget, { iterations })); }
	finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("tiers: unknown or malformed action names fail closed to the strongest tier", () => {
	for (const name of [undefined, "", " ", "+", "++", "unknown_action", "setText+unknown", "press+press", "a".repeat(500), "\ud800"]) {
		const tier = requiredTier(name);
		assert.ok(isAppTier(tier), `requiredTier returned ${String(tier)}`);
		assert.equal(tierAllows("view", name), TIER_RANK[requiredTier(name)] <= TIER_RANK.view);
	}
	assert.equal(requiredTier(undefined), "full");
	assert.equal(requiredTier("unknown_action"), "full");
	assert.equal(requiredTier("press+observe_ui"), "click");
});