// Dual-driver fuzz harness for the pure guard/parse chains in this extension.
//
// Driver A replays a checked-in seed corpus, so every input that once found a defect
// stays in the suite as a plain value. Driver B generates inputs from a fixed PRNG
// seed, so a run is reproducible without a network, a clock, Chrome or the desktop.
// Both drivers call the same `check`, which is where a target states its invariant.
//
// The default budget is a unit-test smoke; ROTOM_FUZZ_ITERS raises it for a deep run.
// Nothing here starts a browser, spawns a child or reads page content.

/**
 * @typedef {object} FuzzTargetV1
 * @property {string} name
 * @property {readonly unknown[]} seeds Checked-in inputs that must stay fail-closed.
 * @property {(rng: () => number) => unknown} generate Deterministic input for driver B.
 * @property {(input: unknown, context: any) => void | Promise<void>} check Throws when an invariant breaks.
 * @property {() => Promise<any>} [setup] Optional per-run fixture; shared by both drivers.
 * @property {(context: any) => Promise<void>} [teardown]
 */

export const FUZZ_DEFAULT_ITERATIONS_V1 = 300;

/** Highest accepted ROTOM_FUZZ_ITERS value; a typo must not turn a smoke into a hang. */
const FUZZ_MAX_ITERATIONS_V1 = 500_000;

/**
 * Iteration budget for the PRNG driver. An unset or empty variable keeps the smoke
 * default; a malformed value is refused instead of silently truncating the run.
 */
export function fuzzIterationsV1(fallback = FUZZ_DEFAULT_ITERATIONS_V1, env = process.env) {
	const raw = env.ROTOM_FUZZ_ITERS;
	if (raw === undefined || raw === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > FUZZ_MAX_ITERATIONS_V1)
		throw new Error(`ROTOM_FUZZ_ITERS 必须是 1..${FUZZ_MAX_ITERATIONS_V1} 的整数：${String(raw)}`);
	return parsed;
}

/** mulberry32: 32-bit state, deterministic across processes and platforms. */
export function fuzzRngV1(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

/** Bounded, cycle-safe rendering of a failing input; never dumps a whole corpus entry. */
export function describeFuzzInputV1(input, maxChars = 600) {
	const seen = new WeakSet();
	let rendered;
	try {
		rendered = JSON.stringify(input, (_key, value) => {
			if (typeof value === "number" && !Number.isFinite(value)) return `#${String(value)}`;
			if (typeof value === "bigint") return `#bigint:${value.toString()}`;
			if (typeof value === "symbol") return `#symbol:${value.description ?? ""}`;
			if (typeof value === "function") return "#function";
			if (value && typeof value === "object") {
				if (seen.has(value)) return "#cycle";
				seen.add(value);
			}
			return value;
		});
	}
	catch { rendered = undefined; }
	if (typeof rendered !== "string") rendered = Object.prototype.toString.call(input);
	const characters = [...rendered];
	return characters.length <= maxChars ? rendered : `${characters.slice(0, maxChars).join("")}… (${characters.length} chars)`;
}

/**
 * Run both drivers over one target. Seed failures are reported as such: a seed that
 * stops being rejected is a regression in the checked-in corpus, not a new find.
 */
export async function runFuzzTargetV1(target, options = {}) {
	const iterations = options.iterations ?? fuzzIterationsV1();
	const seed = options.seed ?? 0x726f746f;
	const context = await target.setup?.();
	try {
		for (const [index, entry] of target.seeds.entries()) {
			try { await target.check(entry, context); }
			catch (error) {
				throw new Error(`${target.name}: 种子 #${index} 不再满足不变量：${error instanceof Error ? error.message : String(error)}\n种子：${describeFuzzInputV1(entry)}`);
			}
		}
		const rng = fuzzRngV1(seed);
		for (let index = 0; index < iterations; index += 1) {
			const input = target.generate(rng);
			try { await target.check(input, context); }
			catch (error) {
				throw new Error(`${target.name}: 伪随机输入 #${index} 违反不变量：${error instanceof Error ? error.message : String(error)}\n输入：${describeFuzzInputV1(input)}`);
			}
		}
	}
	finally { await target.teardown?.(context); }
	return { name: target.name, seeds: target.seeds.length, generated: iterations, seed };
}

/** Shape of an error thrown by a guard: a real Error with a short, own message. */
export function assertStructuredErrorV1(error, context) {
	if (!(error instanceof Error))
		throw new Error(`${context}: 抛出的不是 Error（${Object.prototype.toString.call(error)}）`);
	if (typeof error.message !== "string" || error.message.length === 0)
		throw new Error(`${context}: 抛出的 Error 没有消息`);
	// An internal crash (property access / coercion / call on a non-function) is not a
	// refusal: the guard fell over instead of reporting why the input is unacceptable.
	if (/^(Cannot read|Cannot convert|Cannot set|Cannot create|Cannot use|object is not extensible|.* is not a function|.* is not iterable|.* of (undefined|null)|.*\.(find|map|filter|some|includes|slice|replace|toLowerCase) is not a function)/u.test(error.message))
		throw new Error(`${context}: 结构化拒绝变成了内部崩溃：${error.message}`);
	return error;
}

/** Run `operation` and classify: `accepted` for a settled value, `refused` for a guard error. */
export async function settleV1(operation, context) {
	try { return { kind: "accepted", value: await operation() }; }
	catch (error) {
		assertStructuredErrorV1(error, context);
		return { kind: "refused", message: error.message };
	}
}