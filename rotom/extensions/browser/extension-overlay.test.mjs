import assert from "node:assert/strict";
import test from "node:test";
import { PASSWORD_MANAGER_EXTENSION_IDS_V1, foreignExtensionInterventionV1, overlayCleanupRecordV1, removePasswordManagerOverlaysV1 } from "./chrome-extension/extension-overlay.js";

function fakeElement({ src, id = "", className = "" } = {}) {
	return {
		id,
		className,
		getAttribute: (name) => (name === "src" ? src ?? null : null),
		removed: false,
		remove() { this.removed = true; },
	};
}

test("只有已知的第三方扩展拦截特征触发自愈", () => {
	assert.equal(foreignExtensionInterventionV1("Cannot access a chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/page.html"), true);
	assert.equal(foreignExtensionInterventionV1("Detached while handling command."), true);
	assert.equal(foreignExtensionInterventionV1("Debugger is not attached to the tab"), false);
	assert.equal(foreignExtensionInterventionV1("Cannot access contents of the page"), false);
	assert.equal(foreignExtensionInterventionV1(""), false);
	assert.equal(foreignExtensionInterventionV1(undefined), false);
});

test("清理只移除可证明属于密码管理器的节点，正常页面内容不动", () => {
	const onePassword = fakeElement({ src: "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline.html" });
	const bitwardenHost = fakeElement({ id: "bitwarden-notification-bar", className: "bitwarden-host" });
	const bitwardenByClass = fakeElement({ className: "bitwarden-manual-popover" });
	const normalFrame = fakeElement({ src: "https://www.youtube.com/embed/abc" });
	const normalElement = fakeElement({ id: "save", className: "primary button" });
	const foreignExtension = fakeElement({ src: "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/page.html" });
	// Page-side functions read the real `document` global because they run inside the tab.
	globalThis.document = { querySelectorAll: () => [onePassword, bitwardenHost, bitwardenByClass, normalFrame, normalElement, foreignExtension] };
	const removed = removePasswordManagerOverlaysV1(PASSWORD_MANAGER_EXTENSION_IDS_V1);
	assert.deepEqual(removed, ["chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline.html", "bitwarden-notification-bar", "bitwarden-manual-popover"]);
	assert.deepEqual([onePassword.removed, bitwardenHost.removed, bitwardenByClass.removed], [true, true, true]);
	assert.deepEqual([normalFrame.removed, normalElement.removed, foreignExtension.removed], [false, false, false], "未登记扩展与正常页面节点绝不触碰");
});

test("清理拒绝非法 host 列表并保持有界", () => {
	const frames = Array.from({ length: 15 }, () => fakeElement({ src: "chrome-extension://hdokiejnpimakedhajhdlcegeplioahd/x.html" }));
	globalThis.document = { querySelectorAll: () => frames };
	assert.deepEqual(removePasswordManagerOverlaysV1(undefined), [], "缺省 host 列表时什么都不删");
	assert.deepEqual(removePasswordManagerOverlaysV1(["../../etc", "HDOKIEJNPIMAKEDHAJHDLCEGEPLIOAHD"]), [], "只接受 32 位扩展 id 常量");
	assert.equal(removePasswordManagerOverlaysV1(PASSWORD_MANAGER_EXTENSION_IDS_V1).length, 10);
	assert.equal(frames.filter((frame) => frame.removed).length, 10);
});

test("清理摘要只报数量与去重后的来源", () => {
	assert.equal(overlayCleanupRecordV1([]), undefined);
	assert.equal(overlayCleanupRecordV1(undefined), undefined);
	assert.deepEqual(overlayCleanupRecordV1(["chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/a.html", "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/a.html", "bitwarden-notification-bar"]),
		{ removed: 3, origins: ["chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/a.html", "bitwarden-notification-bar"] });
});