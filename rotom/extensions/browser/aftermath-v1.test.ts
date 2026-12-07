// The client validates every aftermath field before the model sees it: an action's
// consequences are page-adjacent data, and a malformed one must not become a weaker claim.
import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeBrowserAftermathV1 } from "./browser-relay-sanitize-action.ts";

test("aftermath 只保留可验证的字段，未观察到的状态不写成 0", () => {
	assert.equal(sanitizeBrowserAftermathV1(undefined), undefined);
	const plain = sanitizeBrowserAftermathV1({ navigated: false });
	assert.deepEqual(plain, { navigated: false });
	assert.throws(() => sanitizeBrowserAftermathV1({}), /browser aftermath 无效/u, "navigated 缺失就是无效报告");
	assert.throws(() => sanitizeBrowserAftermathV1({ navigated: "yes" }), /browser aftermath 无效/u);
	assert.equal(sanitizeBrowserAftermathV1({ navigated: true, httpStatus: 99 }).httpStatus, undefined, "非法状态码被丢弃");
	assert.equal(sanitizeBrowserAftermathV1({ navigated: true, redirects: 0 }).redirects, undefined, "0 次跳转不作为证据上报");
	assert.equal(sanitizeBrowserAftermathV1({ navigated: true, redirects: 2 }).redirects, 2);
});

test("URL 走与 observation 相同的显示规则，错误页保留原始 URL", () => {
	const aftermath = sanitizeBrowserAftermathV1({ navigated: true, from: "https://a.test/x", url: "https://a.test/y" });
	assert.equal(aftermath?.from, "https://a.test/x");
	const error = sanitizeBrowserAftermathV1({ navigated: true, url: "chrome-error://chromewebdata/", errorPage: { kind: "chrome-error", url: "chrome-error://chromewebdata/" } });
	assert.equal(error?.url, undefined, "非 http(s) 的最终 URL 不当作页面地址回显");
	assert.deepEqual(error?.errorPage, { kind: "chrome-error", url: "chrome-error://chromewebdata/" });
});

test("弹窗条目区分 adopted 与 needs-approval，非法名字与非法状态被丢弃", () => {
	const aftermath = sanitizeBrowserAftermathV1({
		navigated: true,
		newTabs: [
			{ tabId: 3, status: "adopted", tabName: "popup-1", url: "https://a.test/x" },
			{ tabId: 4, status: "needs-approval", url: "https://b.test/y", origin: "https://b.test" },
			{ tabId: 5, status: "maybe" },
			{ tabId: 6, status: "adopted", tabName: "../etc/passwd" },
			{ status: "adopted" },
		],
	});
	assert.deepEqual(aftermath?.newTabs, [
		{ tabId: 3, status: "adopted", tabName: "popup-1", url: "https://a.test/x" },
		{ tabId: 4, status: "needs-approval", url: "https://b.test/y", origin: "https://b.test" },
		{ tabId: 6, status: "adopted" },
	]);
	assert.equal(sanitizeBrowserAftermathV1({ navigated: true, newTabs: [] })?.newTabs, undefined, "空列表不占用结果空间");
	// 拒绝与失败必须带得出原因和 origin，否则调用方无法申请或少写一个判断
	const refused = sanitizeBrowserAftermathV1({
		navigated: true,
		newTabs: [
			{ tabId: 1, status: "needs-approval", reason: "lease", url: "https://a.test/x" },
			{ tabId: 2, status: "adoption-failed", reason: "attach-failed", url: "https://a.test/y" },
			{ tabId: 3, status: "needs-approval", reason: "bogus", url: "https://a.test/z" },
			{ tabId: 4, status: "adopted", reason: "quota", tabName: "popup-1" },
		],
	});
	assert.deepEqual(refused?.newTabs, [
		{ tabId: 1, status: "needs-approval", reason: "lease", url: "https://a.test/x" },
		{ tabId: 2, status: "adoption-failed", reason: "attach-failed", url: "https://a.test/y" },
		{ tabId: 3, status: "needs-approval", url: "https://a.test/z" },
		{ tabId: 4, status: "adopted", tabName: "popup-1" },
	]);
});

test("challenge 与 dialog 走各自的校验，坏形状直接拒绝", () => {
	const aftermath = sanitizeBrowserAftermathV1({
		navigated: true,
		challenge: { kind: "non-interactive", provider: "cloudflare", status: "cleared" },
		dialog: { tabId: 1, type: "alert", message: "hi" },
		crashed: true,
	});
	assert.equal(aftermath?.challenge?.status, "cleared");
	assert.equal(aftermath?.dialog?.type, "alert");
	assert.equal(aftermath?.crashed, true);
	assert.throws(() => sanitizeBrowserAftermathV1({ navigated: true, challenge: { kind: "block", provider: "x", status: "cleared" } }), /不适用于 block/u);
	assert.throws(() => sanitizeBrowserAftermathV1({ navigated: true, dialog: { tabId: 1, type: "bogus" } }), /dialog type 无效/u);
});