// Protocol-shape tests: URL canonicalization, principal tokens, observation,
// interaction-effect and screenshot validation.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BROWSER_MAIN_AGENT_ID_V1, MAX_RELAY_SCREENSHOT_BYTES, browserPrincipalV1, canonicalBrowserUrlV1 } from "./browser-relay.ts";
import { browserInteractionExpectationOutcomeV1, sanitizeBrowserInteractionEffectV1, sanitizeBrowserObservationV1 } from "./browser-relay-sanitize.ts";
import { BrowserArtifactStoreV1, validateBrowserScreenshotV1 } from "./browser-relay-artifacts.ts";

test("browser URL 拒绝 file/javascript/userinfo", () => {
	assert.equal(canonicalBrowserUrlV1("https://example.com/a?b=1"), "https://example.com/a?b=1");
	for (const value of ["file:///etc/passwd", "javascript:alert(1)", "https://user:secret@example.com/"]) assert.throws(() => canonicalBrowserUrlV1(value));
});

test("browser observation 只接受已知的 visibilityState，旧扩展缺字段仍兼容", () => {
	const base = {
		schemaVersion: 1, kind: "rotom-browser-observation", tabName: "main", tabId: 7, documentGeneration: 2, observationEpoch: 3,
		url: "https://example.com/", title: "Visible page", status: "complete", truncated: false,
		contentCoverage: "rendered-dom", contentComplete: false, nodes: [],
	};
	assert.equal(sanitizeBrowserObservationV1({ ...base, visibilityState: "visible" }).visibilityState, "visible");
	assert.equal(sanitizeBrowserObservationV1({ ...base, visibilityState: "hidden" }).visibilityState, "hidden");
	assert.equal(sanitizeBrowserObservationV1(base).visibilityState, undefined, "未重载的旧扩展不带该字段，必须继续可用");
	// 未知取值说明 extension 与宣告的 protocol 不一致，不能当成普通结果。
	assert.throws(() => sanitizeBrowserObservationV1({ ...base, visibilityState: "prerender" }), /visibilityState/u);
});

test("browser observation 保留凭据形状文本，仍隐藏 URL query/hash 并限制输出", () => {
	const value = sanitizeBrowserObservationV1({
		schemaVersion: 1, kind: "rotom-browser-observation", tabName: "main", tabId: 7, documentGeneration: 2, observationEpoch: 3,
		url: "https://example.com/path?token=secret#private", title: "Authorization: Bearer abcdefghijklmnop",
		status: "complete", truncated: false, contentCoverage: "rendered-dom", contentComplete: false,
		nodes: [
			{ ref: "ax_2_1", role: "heading", name: "Public title", states: [] },
			{ ref: "ax_2_2", role: "textbox", name: "password: hunter2", states: ["token=fixture-value"] },
		],
	});
	assert.equal(value.url, "https://example.com/path?%3Credacted%3E#%3Credacted%3E");
	assert.equal(value.title, "Authorization: Bearer abcdefghijklmnop");
	assert.equal(value.nodes[1].name, "password: hunter2");
	assert.deepEqual(value.nodes[1].states, ["token=fixture-value"]);
	for (const text of ['{"password":"hunter2"}', "Cookie: sid=fixture", "ghp_abcdefghijklmnopqrstuvwxyz", "sk-proj-abcdefghijklmnop", "-----BEGIN PRIVATE KEY-----"]) {
		assert.equal(sanitizeBrowserObservationV1({ ...value, title: text }).title, text);
	}
	const bounded = sanitizeBrowserObservationV1({ ...value, title: "x".repeat(2_000), nodes: [
		{ ref: "ax_2_3", role: "text\u0000box", name: "password: fixture\u0001\nvalue", states: ["token=fixture\u0007"] },
		{ ref: "ax_2_4", role: "textbox", name: "x".repeat(2_000), states: ["x".repeat(200)] },
	] });
	assert.equal(bounded.title.length, 1_024);
	assert.equal(bounded.nodes[0].role, "textbox");
	assert.equal(bounded.nodes[0].name, "password: fixture\nvalue");
	assert.deepEqual(bounded.nodes[0].states, ["token=fixture"]);
	assert.equal(bounded.nodes[1].name.length, 1_024);
	assert.equal(bounded.nodes[1].states![0].length, 128);
	assert.equal(value.contentComplete, false);
	assert.throws(() => sanitizeBrowserObservationV1({ ...value, digest: undefined, observationEpoch: undefined }), /observationEpoch/u);
});

test("query evidence is bounded, explicit and cannot claim complete content", () => {
	const input = { schemaVersion: 1, kind: "rotom-browser-observation", tabName: "main", tabId: 7, documentGeneration: 1, observationEpoch: 1,
		url: "https://example.test", status: "complete", nodes: [], truncated: false, contentCoverage: "rendered-dom", contentComplete: false,
		selection: { text: "查询", sourceNodes: 1101, scannedAxNodes: 1101, scanTruncated: false, matchesTruncated: false } };
	assert.deepEqual(sanitizeBrowserObservationV1(input).selection, input.selection);
	for (const patch of [{ text: "" }, { text: undefined }, { role: 1 }, { scannedAxNodes: -1 }, { sourceNodes: -1 }, { scanTruncated: "false" }, { matchesTruncated: true }]) {
		assert.throws(() => sanitizeBrowserObservationV1({ ...input, selection: { ...input.selection, ...patch } }), /selection/u);
	}
	assert.throws(() => sanitizeBrowserObservationV1({ ...input, contentCoverage: "scroll-end", contentComplete: true }), /selection/u);
	const capped = sanitizeBrowserObservationV1({ ...input, nodes: Array.from({ length: 1001 }, (_, i) => ({ ref: `ax_1_${i}`, role: "button", name: "Query" })) });
	assert.equal(capped.nodes.length, 1000);
	assert.equal(capped.selection?.matchesTruncated, true);
	assert.equal(capped.truncated, true);
});

test("browser observation 只有 scroll-end 且未截断时允许全文完成", () => {
	const complete = sanitizeBrowserObservationV1({
		schemaVersion: 1, kind: "rotom-browser-observation", tabName: "main", tabId: 7, documentGeneration: 2, observationEpoch: 4,
		url: "https://example.com/doc", title: "Doc", status: "complete", nodes: [], truncated: false,
		contentCoverage: "scroll-end", contentComplete: true, scanSteps: 9, scannedContainers: 1, scrolledContainers: 1,
	});
	assert.equal(complete.contentComplete, true);
	assert.equal(complete.scrolledContainers, 1);
	assert.throws(() => sanitizeBrowserObservationV1({ ...complete, digest: undefined, contentCoverage: "rendered-dom", contentComplete: true }), /scroll-end/u);
});

test("text delta metadata survives sanitization but cannot claim complete content", () => {
	const observation = {
		schemaVersion: 1, kind: "rotom-browser-observation", tabName: "main", tabId: 7, documentGeneration: 2, observationEpoch: 4,
		url: "https://example.com/doc", title: "", status: "complete", nodes: [], truncated: true,
		contentCoverage: "rendered-dom", contentComplete: false, omittedUnchangedTextNodes: 3, textBaselineEpoch: 2,
	};
	const result = sanitizeBrowserObservationV1(observation);
	assert.equal(result.omittedUnchangedTextNodes, 3);
	assert.equal(result.textBaselineEpoch, 2);
	assert.equal(result.truncated, true);
	for (const invalid of [
		{ omittedUnchangedTextNodes: 0 }, { omittedUnchangedTextNodes: undefined }, { textBaselineEpoch: undefined },
		{ textBaselineEpoch: 4 }, { textBaselineEpoch: -1 }, { omittedUnchangedTextNodes: 1.5 },
		{ contentCoverage: "scroll-end", contentComplete: true },
	]) assert.throws(() => sanitizeBrowserObservationV1({ ...observation, ...invalid }), /text delta/u);
});

test("screenshot artifact 使用 AES-GCM 私有落盘且关闭后删除", async () => {
	const store = await BrowserArtifactStoreV1.open();
	const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("SECRET-SCREENSHOT")]);
	const screenshot = validateBrowserScreenshotV1({ schemaVersion: 1, kind: "rotom-browser-screenshot", tabName: "main", tabId: 7, documentGeneration: 2, observationEpoch: 5, viewport: { width: 1280, height: 800, pageX: 0, pageY: 0, scale: 1 }, mimeType: "image/jpeg", data: jpeg.toString("base64") });
	assert.throws(() => validateBrowserScreenshotV1({ ...screenshot, observationEpoch: 0 }), /identity/u);
	const artifact = await store.storeScreenshot(screenshot);
	const path = join(store.rootDir, `${artifact.artifactId}.bin`);
	const stored = await readFile(path);
	assert.equal(stored.subarray(0, 8).toString("ascii"), "PIBRART1");
	assert.equal(stored.includes(Buffer.from("SECRET-SCREENSHOT")), false);
	await store.close();
	await assert.rejects(readFile(path), /ENOENT/);
});

test("browser principal 拒绝空值、控制字符与超长 token", () => {
	assert.deepEqual(browserPrincipalV1("s1", {}, {}), { agentId: "main", rootSessionId: "s1" });
	assert.deepEqual(browserPrincipalV1("s1", { agentId: "run_1", rootSessionId: "root" }, { ROTOM_BROWSER_AGENT_ID: "env-agent" }), { agentId: "run_1", rootSessionId: "root" }, "显式输入优先于环境变量");
	for (const overrides of [{ agentId: "" }, { agentId: "a b" }, { agentId: "x".repeat(513) }, { rootSessionId: "line\nbreak" }, { leaseToken: "\u0000" }]) {
		assert.throws(() => browserPrincipalV1("s1", overrides, {}), /不是有界的可打印 ASCII token/u);
	}
});

test("interaction effect 保留凭据形状文本，仍限制证据形状与长度", () => {
	const effect = sanitizeBrowserInteractionEffectV1({
		dispatch: "mouse", coordinate: true, hitNodeName: "canvas",
		target: { observed: true, changed: null, transitions: ["checked=false→true", "password: hunter2"] },
		expectation: { requested: "checked=true", outcome: "met" },
	});
	assert.deepEqual(effect.target, { observed: true, changed: null, transitions: ["checked=false→true", "password: hunter2"] });
	assert.equal(browserInteractionExpectationOutcomeV1(effect), "met");
	assert.equal(browserInteractionExpectationOutcomeV1(sanitizeBrowserInteractionEffectV1({ expectation: { requested: "checked=true", outcome: "weird" } })), "unknown");
	assert.equal(browserInteractionExpectationOutcomeV1(sanitizeBrowserInteractionEffectV1({ dispatch: "mouse" })), undefined);
	assert.equal(browserInteractionExpectationOutcomeV1(undefined), undefined);
	assert.equal((sanitizeBrowserInteractionEffectV1({ hitNodeName: "x".repeat(400) }).hitNodeName as string).length, 256);
	for (const invalid of [undefined, "effect", { target: { nested: { deeper: 1 } } }, { "bad-key": 1 }, { transitions: Array.from({ length: 17 }, () => "a") }, { moved: Number.NaN }, { at: new Date() }]) {
		assert.throws(() => sanitizeBrowserInteractionEffectV1(invalid), /browser interaction effect/u);
	}
});

test("截图传输上限 8 MiB，但模型的截图仍限制在 768 KiB", () => {
	const base = { schemaVersion: 1, kind: "rotom-browser-screenshot", tabName: "main", tabId: 7, documentGeneration: 2, observationEpoch: 5, viewport: { width: 1280, height: 800, pageX: 0, pageY: 0, scale: 1 }, mimeType: "image/jpeg" };
	const jpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(Math.max(0, bytes - 3))]).toString("base64");
	const large = new Uint8Array(2 * 1024 * 1024);
	large.set([0xff, 0xd8, 0xff]);
	const big = Buffer.from(large).toString("base64");
	assert.throws(() => validateBrowserScreenshotV1({ ...base, data: big }), /payload/u, "模型侧仍按 768 KiB 拒绝");
	const accepted = validateBrowserScreenshotV1({ ...base, data: big }, MAX_RELAY_SCREENSHOT_BYTES);
	assert.equal(accepted.data.length, big.length, "协议侧接受 8 MiB 以内的截图");
});
