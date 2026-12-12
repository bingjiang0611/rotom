import type { Block } from "./harvest-tree.ts";

// What the human wrote: strip injected templates, then decide whether a message is a
// correction, a bare continue, or the same request again. Precision over recall.

export const EXCERPT_CHARS = 240;

// Strong-ish phrases only; precision over recall, since every hit costs triage time.
// Revised 2026-11-30 from 67 labeled hits on one machine (31 true, 36 false): questions and
// forward-looking instructions caused most false hits (`为什么不`, `为什么没`, `还是没懂`, a leading
// `不是……吗`, `不要再`), while `我说的是…` and `还是不行` were almost always real. Indices keep their
// slots so recorded pattern numbers stay comparable; a slot's meaning is documented here.
export const CORRECTION_PATTERNS: readonly RegExp[] = [
	// 0: a reply that opens by rejecting the last answer. A bare leading `不是` was mostly a question.
	/^(不对|错了|搞错|理解错)/u,
	// 1: misunderstanding, or a reminder of something already agreed (`不是说…吗` is a reminder).
	/(你搞错|你理解错|理解错了|搞错了|不是之前说过|不是说)/u,
	// 2: something the agent left out, named with an action or asked as `为什么你没…`; a check that
	// ends in 吧/吗 (`你没改过…吧？`) is a question, not one.
	/(你没有?[^，,。？?！!\n]{0,4}?(?:跑|测|改|做|按|看|读|写|提交|推送|运行|验证|检查|处理|更新)(?![^，,。？?！!\n]*[吧吗][？?])|为什么你没|你为什么没|你漏了|漏掉了|你忘了|你又)/u,
	// 3: restating what was asked.
	/(我说的是|我是说|我的意思是|我让你|不是让你|我要的是|我没让你|我没有让你)/u,
	// 4: the same failure again. `还是没` counts only with an outcome, not `还是没懂` or `还是没有…`.
	/(为什么又|怎么又|又错|还是不行|还是错|还是没(?:好|用|生效|修好|解决|效果|变化|成功|反应))/u,
	// 5: objecting to what was done. `不要再` / `别再` set rules for later steps far more often.
	/(不要这样|谁让你)/u,
	/\b(that'?s (wrong|not right|not what)|not what i (asked|meant|said|wanted))\b/iu,
	/\b(you (didn'?t|did not|forgot|missed|ignored)|i (said|asked|told you)|why did(n'?t)? you|still (broken|failing|wrong|not working))\b/iu,
	/^(no[,.! ]|wrong\b|stop\b)/iu,
];

export const BARE_CONTINUE = new Set([
	"继续", "继续吧", "继续做", "继续啊", "接着", "接着做", "接着来", "往下做", "下一步", "别停", "不要停", "然后呢", "继续执行", "go", "go on",
	"continue", "keep going", "proceed", "next", "carry on", "继续。", "继续!", "继续！",
]);

/** `/skill:<name>` expands into this block; only the text after it is what the user typed. */
const SKILL_BLOCK = /^<skill name="[^"]*" location="[^"]*">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/u;
/**
 * Goal text delivered as a user message but written by the Goal runtime, not typed: a resume of
 * any stopped state (paused, blocked, usage- or budget-limited, waiting) and every automatic
 * continuation, which carries a `pi-goal-continuation` marker. A run of continuations once showed
 * up as dozens of user repeats on one machine. `/goal <objective>` and an objective update stay
 * human text: the person typed that objective.
 */
const GOAL_INJECTED_BLOCK = /^(?:The user explicitly resumed the [\w-]+ \/goal\.|The active \/goal was waiting for an external event, and the user explicitly resumed it\.|Continue the active \/goal until it is complete:)|<!--\s*pi-goal-continuation:/u;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is Block => isRecord(block) && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

/** The part of a user message the human wrote; a skill template is injected text, not a request. */
export function humanText(text: string): string {
	const match = text.match(SKILL_BLOCK);
	if (match) return (match[1] ?? "").trim();
	return GOAL_INJECTED_BLOCK.test(text) ? "" : text;
}

/**
 * A pasted clipboard image arrives as the path of a temp file, not as words the person wrote.
 * Two different pastes share that path except for the file name, so their bigrams overlap far
 * past the repeat threshold and the second paste reads as the same request again.
 */
export const ATTACHMENT_PATH = /^(?:~|\.{1,3})?\/\S+\.(?:png|jpe?g|gif|webp|heic|bmp|tiff?|pdf)$/iu;

/**
 * The text two user turns can actually be compared on: attachment references removed. An empty
 * result means the message carries no words of its own, so it neither repeats nor sets a baseline.
 */
export function comparableText(text: string): string {
	return text.split(/\s+/u).filter((token) => token && !ATTACHMENT_PATH.test(token)).join(" ").trim();
}

export function clip(text: string, fromEnd = false): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	if (flat.length <= EXCERPT_CHARS) return flat;
	return fromEnd ? `…${flat.slice(-EXCERPT_CHARS)}` : `${flat.slice(0, EXCERPT_CHARS)}…`;
}

export function normalized(text: string): string {
	return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * The fragments that differ between otherwise identical messages: a commit id, a build number, a
 * request counter. A dispatcher that re-sends one template with a new id in it is one instruction,
 * not N, but only once those fragments collapse to the same thing.
 *
 * Narrow on purpose: long hexadecimal ids that also carry a digit, and runs of six digits or more.
 * An ordinary word that happens to sit inside a-f (`defaced`) is a word, and widening this to
 * other tokens would merge requests that are genuinely different.
 */
export const REPEAT_VARIABLE = /(?=[0-9a-f]*[0-9])[0-9a-f]{7,}|[0-9]{6,}/giu;

/** Bigram overlap that marks two requests as the same request. One source for every repeat detector. */
export const REPEAT_SIMILARITY_THRESHOLD = 0.8;
/** Neither punctuation, symbol nor whitespace, so `normalized` keeps it as one placeholder. */
const REPEAT_VARIABLE_MARK = "\uE000";

/**
 * The key a user message is counted under by the routine-repeat rule
 * (see harvest-repeat.ts): variable fragments collapse first, then the text is normalized.
 */
export function repeatKey(text: string): string {
	return normalized(text.replace(REPEAT_VARIABLE, REPEAT_VARIABLE_MARK));
}

export function bigrams(text: string): Set<string> {
	const result = new Set<string>();
	for (let index = 0; index < text.length - 1; index++) result.add(text.slice(index, index + 2));
	return result;
}

export function similarity(left: string, right: string): number {
	const a = bigrams(normalized(left));
	const b = bigrams(normalized(right));
	if (a.size === 0 || b.size === 0) return normalized(left) === normalized(right) ? 1 : 0;
	let shared = 0;
	for (const gram of a) if (b.has(gram)) shared++;
	return shared / (a.size + b.size - shared);
}

/**
 * Index of the first correction pattern that matches, or -1. Recorded on each correction
 * incident (never the text), so the false-positive rate of each pattern can be measured against
 * replay origin checks on the machine that holds the sessions: on 2026-11-29 all six dfmodel
 * corrections on one machine were false positives, mostly constraints or new requests that
 * contained a negation.
 */
export function correctionPattern(text: string): number {
	return correctionPatterns(text)[0] ?? -1;
}

/** Every correction pattern that matches, so a pattern hidden behind an earlier one is still counted. */
export function correctionPatterns(text: string): number[] {
	const head = text.trim().slice(0, 400);
	if (head.length === 0) return [];
	return CORRECTION_PATTERNS.flatMap((pattern, index) => (pattern.test(head) ? [index] : []));
}

export function isCorrection(text: string): boolean {
	return correctionPattern(text) >= 0;
}

export function isBareContinue(text: string): boolean {
	return BARE_CONTINUE.has(text.trim().toLowerCase().replace(/[。.!！~～]+$/u, "")) || BARE_CONTINUE.has(text.trim());
}
