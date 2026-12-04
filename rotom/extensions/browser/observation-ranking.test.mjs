import assert from "node:assert/strict";
import test from "node:test";
import { RANK_ACTIONABLE_ROLES_V1, layoutRectsFromSnapshotV1, rankObservationCandidatesV1, viewportFromLayoutMetricsV1 } from "./chrome-extension/observation-ranking.js";

const ax = (id, role, name, extra = {}) => ({ nodeId: String(id), backendDOMNodeId: id, role: { value: role }, name: { value: name }, ...extra });
const record = (node, scopeId = "r") => ({ node, scopeId, role: node.role.value, name: node.name.value });
const geometry = (rects, viewport = { x: 0, y: 0, width: 800, height: 600 }) => ({ rects: new Map(rects), viewport });

test("六层排序把视口内控件排在视口外的留存节点之前，同层内保持文档顺序", () => {
	const offscreen = Array.from({ length: 6 }, (_, index) => ax(index + 10, "button", `Retired control ${index}`, { childIds: [], properties: [] }));
	const inView = [ax(1, "button", "Save draft"), ax(2, "link", "Open logs"), ax(3, "StaticText", "Deploy form ready")];
	const records = [...offscreen, ...inView].map((node) => record(node));
	const rects = [
		...[10, 11, 12, 13, 14, 15].map((id) => [id, { x: 0, y: 900 + id * 40, width: 120, height: 24 }]),
		[1, { x: 10, y: 10, width: 80, height: 24 }],
		[2, { x: 100, y: 10, width: 80, height: 24 }],
		[3, { x: 10, y: 40, width: 200, height: 16 }],
	];
	const ranked = rankObservationCandidatesV1(records, geometry(rects));
	assert.deepEqual(ranked.candidates.slice(0, 3).map((entry) => entry.record.name), ["Save draft", "Open logs", "Deploy form ready"], "视口内按 2/2/3 层且保持文档顺序");
	assert.deepEqual(ranked.candidates.slice(3).map((entry) => entry.record.name), offscreen.map((node) => node.name.value), "视口外保持原顺序");
	assert.deepEqual(ranked.report.bands, [0, 2, 1, 0, 0, 6]);
	assert.equal(ranked.report.geometry, "dom-snapshot");
});

test("活跃对话框和焦点元素及其直接语义上下文排在最前", () => {
	const dialog = ax(20, "dialog", "Publish this deployment?", { childIds: ["21", "22"], properties: [] });
	const cancel = ax(21, "button", "Cancel", { childIds: [], properties: [] });
	const confirm = ax(22, "button", "Publish to staging", { childIds: [], parentId: "20", properties: [{ name: "focused", value: { value: true } }] });
	const outside = [ax(30, "button", "Inspect order 1"), ax(31, "button", "Refund order 1")];
	const records = [...outside, dialog, cancel, confirm].map((node) => record(node));
	const rects = [
		[30, { x: 0, y: 0, width: 100, height: 20 }], [31, { x: 0, y: 30, width: 100, height: 20 }],
		[20, { x: 200, y: 200, width: 400, height: 200 }], [21, { x: 220, y: 340, width: 80, height: 24 }], [22, { x: 320, y: 340, width: 120, height: 24 }],
	];
	const ranked = rankObservationCandidatesV1(records, geometry(rects));
	assert.deepEqual(ranked.candidates.slice(0, 3).map((entry) => entry.record.name), ["Publish this deployment?", "Cancel", "Publish to staging"]);
	assert.deepEqual(ranked.report.bands, [3, 2, 0, 0, 0, 0]);
	assert.equal(ranked.report.focusedInViewport, true, "坐标口径自检：焦点元素必须落在视口内");
});

test("几何不可用时退回文档顺序并明确标注，而不是假装排过序", () => {
	const records = [ax(5, "button", "Fifth"), ax(6, "button", "Sixth")].map((node) => record(node));
	const ranked = rankObservationCandidatesV1(records, undefined);
	assert.deepEqual(ranked.candidates.map((entry) => entry.record.name), ["Fifth", "Sixth"]);
	assert.equal(ranked.report.geometry, "unavailable");
	assert.deepEqual(ranked.report.bands, [0, 0, 0, 0, 0, 2]);
	assert.equal(ranked.candidates[0].band, 6);
});

test("DOMSnapshot 的 backendNodeId 与 bounds 对齐，布局指标给出视口", () => {
	const snapshot = {
		documents: [{
			nodes: { backendNodeId: [0, 7, 9] },
			layout: { nodeIndex: [1, 2], bounds: [[10, 20, 30, 40], [50, 60, 70, 80]] },
		}],
	};
	const rects = layoutRectsFromSnapshotV1(snapshot);
	assert.deepEqual([...rects.entries()], [[7, { x: 10, y: 20, width: 30, height: 40 }], [9, { x: 50, y: 60, width: 70, height: 80 }]]);
	assert.deepEqual(viewportFromLayoutMetricsV1({ cssVisualViewport: { pageX: 5, pageY: 900, clientWidth: 800, clientHeight: 600 } }), { x: 5, y: 900, width: 800, height: 600 });
	assert.equal(viewportFromLayoutMetricsV1({ cssVisualViewport: { clientWidth: 0, clientHeight: 600 } }), undefined, "不可用的视口不猜");
	assert.equal(layoutRectsFromSnapshotV1({}).size, 0);
});

test("可操作角色集合覆盖原生控件，不把纯文本当控件", () => {
	for (const role of ["button", "link", "textbox", "checkbox", "combobox", "menuitem", "tab", "switch"]) assert.ok(RANK_ACTIONABLE_ROLES_V1.has(role), role);
	for (const role of ["StaticText", "heading", "paragraph", "RootWebArea"]) assert.equal(RANK_ACTIONABLE_ROLES_V1.has(role), false, role);
});

test("子 iframe 节点不复用主文档同号 backendDOMNodeId 的几何或 Band 1 优先级", () => {
	const mainDialog = ax(10, "dialog", "Main modal", { childIds: ["11"], properties: [] });
	const mainConfirm = ax(11, "button", "Confirm", { childIds: [], parentId: "10", properties: [] });
	// Subframe shares backendDOMNodeId 10 and 11, which must stay isolated in Band 6.
	const frameButtonA = ax(10, "button", "Iframe shadowed button", { childIds: [], properties: [] });
	const frameButtonB = ax(11, "button", "Iframe shadowed confirm", { childIds: [], properties: [] });
	const records = [record(frameButtonA, "f1"), record(frameButtonB, "f1"), record(mainDialog, "r"), record(mainConfirm, "r")];
	const rects = [
		[10, { x: 100, y: 100, width: 300, height: 200 }],
		[11, { x: 120, y: 240, width: 80, height: 24 }],
	];
	const ranked = rankObservationCandidatesV1(records, geometry(rects));
	assert.deepEqual(ranked.candidates.map((entry) => `${entry.record.scopeId}:${entry.record.name}:${entry.band}`), [
		"r:Main modal:1",
		"r:Confirm:1",
		"f1:Iframe shadowed button:6",
		"f1:Iframe shadowed confirm:6",
	]);
});

test("0x0 隐藏元素和折叠模态框不会误入视口或抢占 Band 1，环路子树安全退出", () => {
	const hiddenButton = ax(1, "button", "Zero-size hidden button");
	const hiddenDialog = ax(2, "dialog", "Collapsed dialog", { childIds: ["3"], properties: [] });
	const hiddenDialogBtn = ax(3, "button", "Collapsed dialog action", { childIds: ["2"], parentId: "2", properties: [] });
	const visibleButton = ax(4, "button", "Real visible button");
	// Also test a visible modal whose AX tree contains a cycle.
	const cyclicModal = ax(5, "dialog", "Live modal", { childIds: ["6"], properties: [] });
	const cyclicChild = ax(6, "button", "OK", { childIds: ["5"], parentId: "5", properties: [] });
	const records = [hiddenButton, hiddenDialog, hiddenDialogBtn, visibleButton, cyclicModal, cyclicChild].map((node) => record(node));
	const rects = [
		[1, { x: 10, y: 10, width: 0, height: 0 }],
		[2, { x: 10, y: 10, width: 0, height: 0 }],
		[3, { x: 10, y: 10, width: 80, height: 24 }],
		[4, { x: 20, y: 20, width: 100, height: 30 }],
		[5, { x: 200, y: 100, width: 300, height: 200 }],
		[6, { x: 220, y: 240, width: 60, height: 24 }],
	];
	const ranked = rankObservationCandidatesV1(records, geometry(rects));
	const bandByName = Object.fromEntries(ranked.candidates.map((entry) => [entry.record.name, entry.band]));
	assert.equal(bandByName["Live modal"], 1);
	assert.equal(bandByName["OK"], 1);
	assert.equal(bandByName["Real visible button"], 2);
	assert.equal(bandByName["Zero-size hidden button"], 6);
	assert.equal(bandByName["Collapsed dialog"], 6);
	// Child of collapsed dialog is visible on screen (band 2), NOT promoted to Band 1 by a 0x0 dialog.
	assert.equal(bandByName["Collapsed dialog action"], 2);
});