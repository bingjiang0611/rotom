/**
 * Deterministic dual-driver fuzz harness for this package's pure contract and policy
 * parsing. Driver A replays the checked-in seeds, driver B generates inputs from a fixed
 * PRNG seed, so a run is reproducible without a desktop, a helper or a broker socket.
 *
 * The default budget is a unit-test smoke; ROTOM_FUZZ_ITERS raises it for a deep run.
 */
export interface FuzzTargetV1<I> {
	name: string;
	/** Checked-in inputs that must stay fail-closed. */
	seeds: readonly I[];
	/** Deterministic input for driver B. */
	generate(rng: () => number): I;
	/** Throws when an invariant breaks. */
	check(input: I): void | Promise<void>;
}

export const FUZZ_DEFAULT_ITERATIONS_V1 = 300;
const FUZZ_MAX_ITERATIONS_V1 = 500_000;

export function fuzzIterationsV1(fallback: number = FUZZ_DEFAULT_ITERATIONS_V1, env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.ROTOM_FUZZ_ITERS;
	if (raw === undefined || raw === "") return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > FUZZ_MAX_ITERATIONS_V1)
		throw new Error(`ROTOM_FUZZ_ITERS must be an integer in 1..${FUZZ_MAX_ITERATIONS_V1}: ${String(raw)}`);
	return parsed;
}

/** mulberry32: 32-bit state, deterministic across processes and platforms. */
export function fuzzRngV1(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

function describeInput(input: unknown, maxChars = 600): string {
	let rendered: string;
	try { rendered = JSON.stringify(input, (_key, value: unknown) => (typeof value === "number" && !Number.isFinite(value) ? `#${String(value)}` : value)); }
	catch { rendered = Object.prototype.toString.call(input); }
	const characters = [...rendered];
	return characters.length <= maxChars ? rendered : `${characters.slice(0, maxChars).join("")}… (${characters.length} chars)`;
}

export async function runFuzzTargetV1<I>(target: FuzzTargetV1<I>, options: { iterations?: number; seed?: number } = {}): Promise<{ name: string; seeds: number; generated: number; seed: number }> {
	const iterations = options.iterations ?? fuzzIterationsV1();
	const seed = options.seed ?? 0x63743a6375;
	for (const [index, entry] of target.seeds.entries()) {
		try { await target.check(entry); }
		catch (error) {
			throw new Error(`${target.name}: seed #${index} no longer satisfies its invariant: ${error instanceof Error ? error.message : String(error)}\nseed: ${describeInput(entry)}`);
		}
	}
	const rng = fuzzRngV1(seed);
	for (let index = 0; index < iterations; index += 1) {
		const input = target.generate(rng);
		try { await target.check(input); }
		catch (error) {
			throw new Error(`${target.name}: generated input #${index} broke an invariant: ${error instanceof Error ? error.message : String(error)}\ninput: ${describeInput(input)}`);
		}
	}
	return { name: target.name, seeds: target.seeds.length, generated: iterations, seed };
}

/** Rejection must be a real Error carrying a short refusal message. */
export function assertRefusal(error: unknown, context: string): Error {
	if (!(error instanceof Error)) throw new Error(`${context}: refusal was not an Error (${Object.prototype.toString.call(error)})`);
	if (typeof error.message !== "string" || error.message.length === 0) throw new Error(`${context}: refusal carried no message`);
	if (/^(Cannot read|Cannot convert|Cannot set|Cannot create|.* is not a function|.* is not iterable)/u.test(error.message))
		throw new Error(`${context}: structured refusal turned into an internal crash: ${error.message}`);
	return error;
}