import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_AFTERMATH_NEW_TABS_V1, aftermathFromSignalsV1, browserErrorPageV1, documentStatusFromEntriesV1, popupOriginV1, popupTabNameV1 } from "./chrome-extension/aftermath.js";

test("navigated 只按 generation 变化或 URL 变化判定，未观察到的信号直接省略", () => {
	assert.deepEqual(aftermathFromSignalsV1({}), { navigated: false });
	const same = aftermathFromSignalsV1({ from: "https://a.test/", url: "https://a.test/", generationChanged: false });
	assert.deepEqual(same, { navigated: false, from: "https://a.test/", url: "https://a.test/" });
	assert.equal(aftermathFromSignalsV1({ from: "https://a.test/", url: "https://a.test/next" }).navigated, true);
	assert.equal(aftermathFromSignalsV1({ generationChanged: true }).navigated, true, "relay reload 不改 URL，但仍是一次导航");
	assert.equal("httpStatus" in aftermathFromSignalsV1({ httpStatus: 99 }), false, "越界状态码不冒充可得");
	assert.equal(aftermathFromSignalsV1({ httpStatus: 404 }).httpStatus, 404);
	assert.equal(aftermathFromSignalsV1({ redirects: 0 }).redirects, undefined, "没有观察到跳转就不写 0");
	assert.equal(aftermathFromSignalsV1({ redirects: 3 }).redirects, 3);
});

test("Chrome 错误页单独标出，普通页面不带 errorPage", () => {
	assert.deepEqual(browserErrorPageV1("chrome-error://chromewebdata/"), { kind: "chrome-error", url: "chrome-error://chromewebdata/" });
	assert.equal(browserErrorPageV1("https://example.test/") , undefined);
	assert.equal(browserErrorPageV1(undefined), undefined);
	assert.deepEqual(aftermathFromSignalsV1({ url: "chrome-error://chromewebdata/" }).errorPage, { kind: "chrome-error", url: "chrome-error://chromewebdata/" });
});

test("弹窗按 adopted/needs-approval 区分，needs-approval 必带 origin，非法条目被丢弃", () => {
	const aftermath = aftermathFromSignalsV1({
		newTabs: [
			{ tabId: 7, url: "https://shop.test/cart", status: "adopted", tabName: "popup-1" },
			{ tabId: 8, url: "https://evil.test/", status: "needs-approval" },
			{ tabId: -1, status: "adopted" },
			{ tabId: "9", status: "adopted" },
		],
	});
	assert.deepEqual(aftermath.newTabs, [
		{ tabId: 7, status: "adopted", tabName: "popup-1", url: "https://shop.test/cart" },
		{ tabId: 8, status: "needs-approval", url: "https://evil.test/", origin: "https://evil.test" },
	]);
	assert.equal(popupOriginV1("about:blank"), "null", "about:blank 的 origin 是 null 字面量，不是缺失");
	assert.equal(popupOriginV1("not a url"), undefined);
	const many = aftermathFromSignalsV1({ newTabs: Array.from({ length: 20 }, (_, i) => ({ tabId: i + 1, status: "adopted", url: "https://a.test/" })) });
	assert.equal(many.newTabs.length, MAX_AFTERMATH_NEW_TABS_V1, "弹窗列表有上限，不随页面行为无界增长");
});

test("弹窗命名跳过已占用的名字，用尽后返回 undefined", () => {
	assert.equal(popupTabNameV1(new Set()), "popup-1");
	assert.equal(popupTabNameV1(new Set(["popup-1", "popup-2"])), "popup-3");
	assert.equal(popupTabNameV1(["popup-1"]), "popup-2", "数组输入也接受");
	const exhausted = new Set(Array.from({ length: MAX_AFTERMATH_NEW_TABS_V1 * 8 }, (_, i) => `popup-${i + 1}`));
	assert.equal(popupTabNameV1(exhausted), undefined, "名字用尽时明确失败，不复用别人的名字");
});

test("dialog、crashed 与 challenge 原样带入 aftermath", () => {
	const aftermath = aftermathFromSignalsV1({
		generationChanged: false,
		dialog: { tabId: 1, type: "alert", message: "hi" },
		crashed: true,
		challenge: { kind: "block", provider: "cloudflare", status: "blocked", advice: "stop" },
	});
	assert.equal(aftermath.navigated, false);
	assert.deepEqual(aftermath.dialog, { tabId: 1, type: "alert", message: "hi" });
	assert.equal(aftermath.crashed, true);
	assert.equal(aftermath.challenge.status, "blocked");
	assert.equal(aftermathFromSignalsV1({ crashed: false }).crashed, undefined, "只有确定崩溃才标记");
});
test("跨 URL 重定向按 requestId 链路统计，不按最终 URL 过滤", () => {
	const entries = [
		{ seq: 1, requestId: "r1", resourceType: "Document", url: "https://a.test/", status: 302 },
		{ seq: 2, requestId: "r1", resourceType: "Document", url: "https://b.test/", redirected: true, status: 302 },
		{ seq: 3, requestId: "r1", resourceType: "Document", url: "https://c.test/final", redirected: true, status: 200 },
	];
	assert.deepEqual(documentStatusFromEntriesV1(entries, "https://c.test/final"), { httpStatus: 200, redirects: 2 }, "A -> B -> C 的两次跳转都要计入");
	// 同 URL 重定向（http -> https 同名路径）也只有一条链路，不能重复计数
	const samePath = [
		{ seq: 1, requestId: "r2", resourceType: "Document", url: "http://a.test/x", status: 301 },
		{ seq: 2, requestId: "r2", resourceType: "Document", url: "http://a.test/x", redirected: true, status: 200 },
	];
	assert.deepEqual(documentStatusFromEntriesV1(samePath, "http://a.test/x"), { httpStatus: 200, redirects: 1 });
});

test("串行与并发导航按最后一次落到目标 URL 的链路取状态", () => {
	const entries = [
		{ seq: 1, requestId: "old", resourceType: "Document", url: "https://a.test/", status: 200 },
		{ seq: 2, requestId: "new", resourceType: "Document", url: "https://a.test/", status: 500 },
	];
	assert.deepEqual(documentStatusFromEntriesV1(entries, "https://a.test/"), { httpStatus: 500 }, "后一次导航的状态才是当前状态");
	assert.deepEqual(documentStatusFromEntriesV1(entries, "https://else.test/"), {}, "没有对应的 Document 请求就不编造状态");
	assert.deepEqual(documentStatusFromEntriesV1([], "https://a.test/"), {});
	assert.deepEqual(documentStatusFromEntriesV1(entries, ""), {});
	// 非 Document 资源不参与判定
	assert.deepEqual(documentStatusFromEntriesV1([{ seq: 1, requestId: "x", resourceType: "XHR", url: "https://a.test/", status: 500 }], "https://a.test/"), {});
});

test("拒绝与失败条目必须能区分原因，且都带 origin", () => {
	const aftermath = aftermathFromSignalsV1({
		newTabs: [
			{ tabId: 1, url: "https://shop.test/x", status: "needs-approval", reason: "lease" },
			{ tabId: 2, url: "https://shop.test/y", status: "needs-approval", reason: "quota" },
			{ tabId: 3, url: "https://shop.test/z", status: "adoption-failed", reason: "attach-failed" },
			{ tabId: 4, url: "https://shop.test/w", status: "needs-approval", reason: "made-up" },
			{ tabId: 5, url: "https://shop.test/v", status: "adopted", reason: "lease", tabName: "popup-1" },
		],
	});
	assert.deepEqual(aftermath.newTabs.map((tab) => [tab.status, tab.reason ?? null, tab.origin ?? null]), [
		["needs-approval", "lease", "https://shop.test"],
		["needs-approval", "quota", "https://shop.test"],
		["adoption-failed", "attach-failed", "https://shop.test"],
		["needs-approval", null, "https://shop.test"],
		["adopted", null, null],
	], "未知原因不冒充已知原因；已归属的条目不带 reason/origin");
});
