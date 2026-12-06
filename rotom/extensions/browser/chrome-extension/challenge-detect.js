// Bot-challenge detection for a tab the relay owns.
//
// Three outcomes behave differently and must not be conflated:
//   - `non-interactive`: a JavaScript shield (Cloudflare "Just a moment...") that clears
//     itself. Waiting is the correct action, so the relay polls within a bounded window.
//   - `interactive`: a captcha widget. Only a human can solve it; the relay stops and hands
//     over instead of pretending to wait.
//   - `block`: a hard block page (Cloudflare/Akamai/Imperva). Retrying cannot help and is
//     worse than stopping.
//
// False positives are the real risk: plenty of articles discuss reCAPTCHA. Classification
// therefore needs a short page (a challenge page carries almost no text) or a challenge
// title, and only publishes a provider name and a bounded reason — never page text.

export const CHALLENGE_KINDS_V1 = Object.freeze(["none", "non-interactive", "interactive", "block"]);
/** A page with more text than this is an article, not an interstitial. */
export const CHALLENGE_MAX_TEXT_CHARS_V1 = 3_000;
/** Default wait for a self-clearing shield; the operation deadline still caps it. */
export const CHALLENGE_WAIT_DEFAULT_MS_V1 = 15_000;
export const CHALLENGE_POLL_INTERVAL_MS_V1 = 500;
const MAX_FACTS_TEXT_CHARS = 4_000;
const MAX_RESOURCE_CHARS = 300;
const MAX_RESOURCES = 24;

/** Provider signatures, most specific first. Each entry is matched against page evidence. */
const INTERACTIVE_SIGNATURES_V1 = Object.freeze([
	{ provider: "turnstile", patterns: [/challenges\.cloudflare\.com\/turnstile/iu, /\bturnstile\b/iu] },
	{ provider: "recaptcha", patterns: [/google\.com\/recaptcha/iu, /\brecaptcha\b/iu, /\bg-recaptcha\b/iu] },
	{ provider: "hcaptcha", patterns: [/hcaptcha\.com/iu, /\bhcaptcha\b/iu] },
	{ provider: "arkose", patterns: [/arkoselabs/iu, /\bfuncaptcha\b/iu] },
	{ provider: "perimeterx", patterns: [/perimeterx/iu, /px-captcha/iu, /captcha\.px-cdn\.net/iu] },
	{ provider: "datadome", patterns: [/datadome/iu, /captcha-delivery\.com/iu, /geo\.captcha-delivery\.com/iu] },
	{ provider: "aws-waf", patterns: [/awswaf/iu, /\baws waf\b/iu, /captcha\.awswaf\.com/iu] },
]);

const BLOCK_SIGNATURES_V1 = Object.freeze([
	{ provider: "cloudflare", patterns: [/cloudflare ray id/iu, /attention required/iu, /you have been blocked/iu, /error 10\d\d/iu] },
	{ provider: "akamai", patterns: [/errors\.edgesuite\.net/iu, /\bakamai\b/iu, /reference #\d/iu] },
	{ provider: "imperva", patterns: [/incapsula/iu, /\bimperva\b/iu, /_incapsula_resource/iu] },
]);

const NON_INTERACTIVE_SIGNATURES_V1 = Object.freeze([
	{ provider: "cloudflare", patterns: [/checking your browser/iu, /just a moment/iu, /verif(?:y|ying) you are (?:a )?human/iu, /cf-browser-verification/iu, /cf_chl_/iu, /enable javascript and cookies to continue/iu] },
	{ provider: "akamai", patterns: [/please wait while we verify/iu] },
]);

/** Titles that identify an interstitial even when the page text is long. */
const CHALLENGE_TITLES_V1 = Object.freeze([/just a moment/iu, /attention required/iu, /checking your browser/iu, /access denied/iu, /verify(?:ing)? you are (?:a )?human/iu, /\bsecurity check\b/iu]);

/** Page-side probe. Kept dependency-free because it is serialized into the page. */
export function challengeFactsV1() {
	const text = typeof document.body?.innerText === "string" ? document.body.innerText : "";
	const resources = [];
	const push = (value) => { if (resources.length < 24 && typeof value === "string" && value.length > 0) resources.push(value.slice(0, 300)); };
	for (const element of Array.from(document.querySelectorAll("iframe, script"))) {
		push(element.getAttribute("src"));
		if (resources.length >= 24) break;
	}
	// Interactive widgets often mount as container elements before or without an iframe src.
	const widgets = [
		[".cf-turnstile", "turnstile"],
		[".g-recaptcha", "g-recaptcha"],
		[".h-captcha", "hcaptcha"],
		["#px-captcha, #px-captcha-wrapper, [id^='px-captcha']", "px-captcha"],
		["#ddv1-captcha-container", "datadome"],
		["awswaf-captcha", "awswaf"],
	];
	for (const [selector, token] of widgets) {
		try { if (document.querySelector(selector)) push(token); } catch { /* ignore */ }
	}
	return { url: location.href, title: String(document.title ?? ""), text: text.slice(0, 4000), resources };
}

function evidenceText(facts) {
	const title = typeof facts?.title === "string" ? facts.title : "";
	const text = typeof facts?.text === "string" ? facts.text : "";
	const resources = Array.isArray(facts?.resources) ? facts.resources.filter((value) => typeof value === "string") : [];
	return { title: title.slice(0, 300), text: text.slice(0, MAX_FACTS_TEXT_CHARS), haystack: `${title}\n${text}\n${resources.slice(0, MAX_RESOURCES).map((value) => value.slice(0, MAX_RESOURCE_CHARS)).join("\n")}` };
}

function firstMatch(signatures, haystack) {
	for (const signature of signatures) {
		for (const pattern of signature.patterns) if (pattern.test(haystack)) return signature.provider;
	}
	return undefined;
}

/**
 * Classify one probe. `none` is the answer whenever the evidence is not both specific and
 * exclusive: a long page, or a page whose text merely mentions a provider.
 */
export function classifyChallengeV1(facts) {
	const { title, text, haystack } = evidenceText(facts);
	const shortPage = text.trim().length <= CHALLENGE_MAX_TEXT_CHARS_V1;
	const challengeTitle = CHALLENGE_TITLES_V1.some((pattern) => pattern.test(title));
	if (!shortPage && !challengeTitle) return { kind: "none" };
	// A hard block may also embed a captcha; the block wins because waiting or solving
	// cannot get the page back.
	const blocked = firstMatch(BLOCK_SIGNATURES_V1, haystack);
	if (blocked) return { kind: "block", provider: blocked, reason: challengeTitle ? "title" : "short-page" };
	const interactive = firstMatch(INTERACTIVE_SIGNATURES_V1, haystack);
	if (interactive) return { kind: "interactive", provider: interactive, reason: "widget" };
	const shielded = firstMatch(NON_INTERACTIVE_SIGNATURES_V1, haystack);
	if (shielded) return { kind: "non-interactive", provider: shielded, reason: challengeTitle ? "title" : "short-page" };
	return { kind: "none" };
}

/** Model-facing record; the provider and reason are bounded, the page text never leaves. */
export function challengeRecordV1(verdict, extra = {}) {
	if (verdict?.kind === undefined || verdict.kind === "none") return undefined;
	return {
		kind: verdict.kind,
		provider: typeof verdict.provider === "string" ? verdict.provider : "unknown",
		...(typeof verdict.reason === "string" ? { reason: verdict.reason } : {}),
		...extra,
	};
}

/** Wait budget from the client's env override; the extension never trusts it blindly. */
export function sanitizeChallengeWaitMsV1(value) {
	if (value === undefined) return CHALLENGE_WAIT_DEFAULT_MS_V1;
	if (!Number.isSafeInteger(value) || value < 0 || value > CHALLENGE_WAIT_DEFAULT_MS_V1) return undefined;
	return value;
}

/**
 * Poll a non-interactive shield until it clears, the budget runs out or an interactive
 * challenge replaces it. `probe` returns facts, `classify` defaults to the module's own
 * classifier so the wait decision cannot drift from the first verdict.
 */
export async function waitForChallengeClearanceV1({ probe, sleep, now, budgetMs, classify = classifyChallengeV1, intervalMs = CHALLENGE_POLL_INTERVAL_MS_V1 }) {
	const startedAt = now();
	let verdict = classify(await probe());
	while (verdict.kind === "non-interactive") {
		const elapsedMs = now() - startedAt;
		if (!Number.isSafeInteger(budgetMs) || elapsedMs >= budgetMs) return { cleared: false, elapsedMs, verdict };
		await sleep(Math.min(intervalMs, budgetMs - elapsedMs));
		verdict = classify(await probe());
	}
	return { cleared: verdict.kind === "none", elapsedMs: now() - startedAt, verdict };
}