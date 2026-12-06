// Optional human-like input: paths, holds, cadence and wheel easing.
//
// Everything here is arithmetic on numbers the caller passes in, including the random source,
// so a test can pin the exact path. Nothing in this module touches CDP or the page.
//
// Why this exists at all: some sites behave differently for instant, perfectly straight,
// zero-dwell input. That is a page's business, so the simulation is opt-in and stays off by
// default — it costs wall-clock time on every click, and `bench.mjs` measures that time.

export const HUMAN_INPUT_MIN_PRESS_MS_V1 = 60;
export const HUMAN_INPUT_MAX_PRESS_MS_V1 = 140;
export const HUMAN_INPUT_PATH_STEPS_V1 = 14;
export const HUMAN_INPUT_MAX_PATH_STEPS_V1 = 40;
/** How far the landing point may drift from the element centre, in CSS pixels. */
export const HUMAN_INPUT_LANDING_JITTER_V1 = 2;
export const HUMAN_INPUT_TYPE_MIN_MS_V1 = 45;
export const HUMAN_INPUT_TYPE_MAX_MS_V1 = 165;
/** A long text must not turn one action into a minute of waiting. */
export const HUMAN_INPUT_TYPE_BUDGET_MS_V1 = 3_000;
/** Wheel easing splits one scroll into this many events at most. */
export const HUMAN_INPUT_WHEEL_STEPS_V1 = 4;
export const HUMAN_INPUT_OPT_IN_ENV_V1 = "ROTOM_BROWSER_HUMAN_INPUT";
/** Dwell between approach moves: enough to look like motion, short enough to stay cheap. */
export const HUMAN_MOVE_DELAY_MS_V1 = 12;
/** Pause between eased wheel steps. */
export const HUMAN_WHEEL_STEP_DELAY_MS_V1 = 16;

/** Opt-in only: a parameter wins, then the environment flag. Absent means off. */
export function humanInputRequestedV1(payload, env = {}) {
	if (payload?.humanInput === true) return true;
	if (payload?.humanInput === false) return false;
	return env?.[HUMAN_INPUT_OPT_IN_ENV_V1] === "1";
}

const rand01 = (random) => {
	const value = typeof random === "function" ? Number(random()) : Math.random();
	return Number.isFinite(value) ? Math.min(Math.max(value, 0), 0.999_999) : 0.5;
};

const clampInt = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)));

/**
 * Landing point: integer CSS pixels, nudged off the exact centre. A hit at the geometric
 * centre of every element is the one pattern no person produces.
 */
export function humanLandingPointV1(point, random) {
	const dx = (rand01(random) * 2 - 1) * HUMAN_INPUT_LANDING_JITTER_V1;
	const dy = (rand01(random) * 2 - 1) * HUMAN_INPUT_LANDING_JITTER_V1;
	return { x: Math.round(point.x + dx), y: Math.round(point.y + dy) };
}

/**
 * Minimum-jerk progress: the velocity profile of a real reaching movement, which starts and
 * ends at rest instead of ramping linearly.
 */
export function minimumJerkV1(t) {
	const clamped = Math.min(1, Math.max(0, t));
	return clamped ** 3 * (10 - 15 * clamped + 6 * clamped ** 2);
}

/**
 * Path from the current pointer position to the landing point: a slightly curved, minimum-jerk
 * traversal in integer pixels. The final point is exactly `to`, so the click cannot drift after
 * the hit-test that authorized it.
 */
export function humanPathV1(from, to, { steps = HUMAN_INPUT_PATH_STEPS_V1, random } = {}) {
	const count = clampInt(steps, 2, HUMAN_INPUT_MAX_PATH_STEPS_V1);
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const distance = Math.hypot(dx, dy);
	// Control-point offset perpendicular to the line: bounded by distance, so a short move
	// does not draw a big arc.
	const bend = (rand01(random) * 2 - 1) * Math.min(distance / 4, 40);
	const normalX = distance === 0 ? 0 : -dy / distance;
	const normalY = distance === 0 ? 0 : dx / distance;
	const control = { x: from.x + dx / 2 + normalX * bend, y: from.y + dy / 2 + normalY * bend };
	const points = [];
	for (let index = 1; index <= count; index += 1) {
		const t = minimumJerkV1(index / count);
		const inverse = 1 - t;
		// Quadratic Bézier through the offset control point.
		const x = inverse * inverse * from.x + 2 * inverse * t * control.x + t * t * to.x;
		const y = inverse * inverse * from.y + 2 * inverse * t * control.y + t * t * to.y;
		points.push({ x: Math.round(x), y: Math.round(y) });
	}
	points[points.length - 1] = { x: Math.round(to.x), y: Math.round(to.y) };
	return points;
}

/** Dwell between press and release: 60–140 ms, which is what a deliberate click looks like. */
export function pressHoldMsV1(random) {
	const span = HUMAN_INPUT_MAX_PRESS_MS_V1 - HUMAN_INPUT_MIN_PRESS_MS_V1;
	return clampInt(HUMAN_INPUT_MIN_PRESS_MS_V1 + rand01(random) * span, HUMAN_INPUT_MIN_PRESS_MS_V1, HUMAN_INPUT_MAX_PRESS_MS_V1);
}

/**
 * Delay before each character. `totalMs` stays inside the budget: when the text is too long to
 * type at a human cadence, the caller is told to fall back rather than wait a minute.
 */
export function typingPlanV1(text, random) {
	const characters = [...String(text ?? "")];
	const delays = characters.map(() => clampInt(HUMAN_INPUT_TYPE_MIN_MS_V1 + rand01(random) * (HUMAN_INPUT_TYPE_MAX_MS_V1 - HUMAN_INPUT_TYPE_MIN_MS_V1), HUMAN_INPUT_TYPE_MIN_MS_V1, HUMAN_INPUT_TYPE_MAX_MS_V1));
	const totalMs = delays.reduce((sum, value) => sum + value, 0);
	return { characters, delays, totalMs, withinBudget: totalMs <= HUMAN_INPUT_TYPE_BUDGET_MS_V1 };
}

/**
 * One wheel event split into eased steps: a trackpad or wheel decelerates, so the page sees
 * several smaller deltas instead of a single jump. Integer deltas that sum to the request.
 */
export function easedWheelDeltasV1(delta, steps = HUMAN_INPUT_WHEEL_STEPS_V1) {
	const count = clampInt(steps, 1, HUMAN_INPUT_WHEEL_STEPS_V1);
	const weight = [];
	let total = 0;
	for (let index = 1; index <= count; index += 1) {
		// Ease-out: the first event carries most of the movement.
		const value = 1 - minimumJerkV1(index / (count + 1));
		weight.push(value);
		total += value;
	}
	const deltas = [];
	let assigned = 0;
	for (let index = 0; index < count; index += 1) {
		const share = index === count - 1 ? delta - assigned : Math.round((delta * weight[index]) / total);
		assigned += share;
		deltas.push(share);
	}
	return deltas.filter((value) => value !== 0);
}