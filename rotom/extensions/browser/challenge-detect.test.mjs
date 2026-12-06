import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_POLL_INTERVAL_MS_V1, CHALLENGE_WAIT_DEFAULT_MS_V1, challengeRecordV1, classifyChallengeV1, sanitizeChallengeWaitMsV1, waitForChallengeClearanceV1 } from "./chrome-extension/challenge-detect.js";

const page = (overrides = {}) => ({ url: "https://example.test/", title: "", text: "", resources: [], ...overrides });

test("正常文章即使提到 captcha provider 也不判成挑战", () => {
	const article = page({ title: "How reCAPTCHA works", text: "reCAPTCHA and hCaptcha are widely deployed. ".repeat(120), resources: ["https://www.google.com/recaptcha/api.js"] });
	assert.deepEqual(classifyChallengeV1(article), { kind: "none" }, "长页文本阈值防误报");
	assert.deepEqual(classifyChallengeV1(page({ title: "Blog", text: "Just a moment while the build finishes. ".repeat(200) })), { kind: "none" });
	assert.deepEqual(classifyChallengeV1(undefined), { kind: "none" });
	assert.deepEqual(classifyChallengeV1(page({ text: "Regular small page", resources: [] })), { kind: "none" });
});

test("自清 JS 盾、可交互验证码与硬封禁分级判定", () => {
	assert.deepEqual(classifyChallengeV1(page({ title: "Just a moment...", text: "Checking your browser before accessing example.test" })),
		{ kind: "non-interactive", provider: "cloudflare", reason: "title" });
	assert.deepEqual(classifyChallengeV1(page({ title: "", text: "Verifying you are human" })),
		{ kind: "non-interactive", provider: "cloudflare", reason: "short-page" });
	assert.deepEqual(classifyChallengeV1(page({ title: "Verify you are human", text: "Please complete the check" })),
		{ kind: "non-interactive", provider: "cloudflare", reason: "title" });
	assert.deepEqual(classifyChallengeV1(page({ title: "Security check", text: "Complete the captcha to continue", resources: ["https://challenges.cloudflare.com/turnstile/v0/api.js"] })),
		{ kind: "interactive", provider: "turnstile", reason: "widget" });
	assert.deepEqual(classifyChallengeV1(page({ title: "Attention Required! | Cloudflare", text: "You have been blocked. Cloudflare Ray ID: 8f21ba" })),
		{ kind: "block", provider: "cloudflare", reason: "title" });
	assert.deepEqual(classifyChallengeV1(page({ title: "Access Denied", text: "Reference #18.ac1d2b17", resources: ["https://errors.edgesuite.net/18"] })),
		{ kind: "block", provider: "akamai", reason: "title" });
	assert.deepEqual(classifyChallengeV1(page({ title: "Incapsula incident ID", text: "Request unsuccessful" })),
		{ kind: "block", provider: "imperva", reason: "short-page" });
});

test("硬封禁优先于内嵌验证码：等待或解题都拿不回页面", () => {
	const both = page({ title: "Attention Required! | Cloudflare", text: "You have been blocked", resources: ["https://challenges.cloudflare.com/turnstile/v0/api.js"] });
	assert.deepEqual(classifyChallengeV1(both), { kind: "block", provider: "cloudflare", reason: "title" });
	const datadome = page({ title: "", text: "Verifying you are human", resources: ["https://geo.captcha-delivery.com/captcha/"] });
	assert.deepEqual(classifyChallengeV1(datadome), { kind: "interactive", provider: "datadome", reason: "widget" }, "interactive 先于 non-interactive：会自动跳转的 shield 与仍需人解的控件不同");
});

test("结构化回报只发布 provider/原因，不回传页面正文", () => {
	assert.equal(challengeRecordV1({ kind: "none" }), undefined);
	assert.deepEqual(challengeRecordV1({ kind: "block", provider: "cloudflare", reason: "title" }), { kind: "block", provider: "cloudflare", reason: "title" });
	assert.deepEqual(challengeRecordV1({ kind: "interactive" }, { status: "pending" }), { kind: "interactive", provider: "unknown", status: "pending" });
});

test("等待预算有界且不接受越界配置", () => {
	assert.equal(sanitizeChallengeWaitMsV1(undefined), CHALLENGE_WAIT_DEFAULT_MS_V1);
	assert.equal(sanitizeChallengeWaitMsV1(0), 0);
	assert.equal(sanitizeChallengeWaitMsV1(4_000), 4_000);
	assert.equal(sanitizeChallengeWaitMsV1(-1), undefined);
	assert.equal(sanitizeChallengeWaitMsV1(CHALLENGE_WAIT_DEFAULT_MS_V1 + 1), undefined);
	assert.equal(sanitizeChallengeWaitMsV1(1.5), undefined);
});

test("非交互盾在有界窗口内轮询，清掉才算 cleared", async () => {
	let clock = 1_000;
	const probes = [
		page({ title: "Just a moment...", text: "Checking your browser" }),
		page({ title: "Just a moment...", text: "Checking your browser" }),
		page({ title: "Dashboard", text: "Signed in" }),
	];
	let index = 0;
	const cleared = await waitForChallengeClearanceV1({
		probe: async () => probes[Math.min(index++, probes.length - 1)],
		sleep: async (ms) => { clock += ms; },
		now: () => clock,
		budgetMs: 10_000,
	});
	assert.deepEqual([cleared.cleared, index, cleared.verdict.kind], [true, 3, "none"]);
	assert.ok(cleared.elapsedMs >= 2 * CHALLENGE_POLL_INTERVAL_MS_V1);
});

test("预算耗尽或中途变成交互式验证码时停止等待并如实回报", async () => {
	let clock = 0;
	const exhausted = await waitForChallengeClearanceV1({
		probe: async () => page({ title: "Just a moment...", text: "Checking your browser" }),
		sleep: async (ms) => { clock += ms; },
		now: () => clock,
		budgetMs: 1_200,
	});
	assert.equal(exhausted.cleared, false);
	assert.equal(exhausted.verdict.kind, "non-interactive");
	assert.ok(clock <= 2_000, "不得超出给定预算");

	clock = 0;
	const escalated = await waitForChallengeClearanceV1({
		probe: async () => (clock > 0 ? page({ title: "Security check", text: "Complete the captcha", resources: ["https://hcaptcha.com/1/api.js"] }) : page({ title: "Just a moment...", text: "Checking your browser" })),
		sleep: async (ms) => { clock += ms; },
		now: () => clock,
		budgetMs: 15_000,
	});
	assert.equal(escalated.cleared, false);
	assert.deepEqual([escalated.verdict.kind, escalated.verdict.provider], ["interactive", "hcaptcha"]);
});

test("无 iframe src 的 .cf-turnstile / .g-recaptcha 控件容器仍识别为 interactive", () => {
	const turnstile = page({ title: "Just a moment...", text: "Verify you are human", resources: ["turnstile"] });
	assert.deepEqual(classifyChallengeV1(turnstile), { kind: "interactive", provider: "turnstile", reason: "widget" });
	const recaptcha = page({ title: "Verify Human", text: "Verify you are human", resources: ["g-recaptcha"] });
	assert.deepEqual(classifyChallengeV1(recaptcha), { kind: "interactive", provider: "recaptcha", reason: "widget" });
});