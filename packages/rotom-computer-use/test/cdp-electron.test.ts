import assert from "node:assert/strict";
import test from "node:test";
import {
	cdpPortsForProcessTree,
	configuredCdpPorts,
	discoverCdpPorts,
	parseCdpDiscoveryFromPsOutput,
	parseCdpPortsFromPsOutput,
	resetCdpDiscoveryCache,
} from "../src/cdp.ts";
import { pickTab } from "../src/cdp-tab-pick.ts";
import { isElectronOrChromiumApp } from "../src/platform/macos/browser.ts";

test("configured CDP ports accept PORT and PORTS, dedupe, and reject invalid values", () => {
	assert.deepEqual(configuredCdpPorts({ PI_COMPUTER_USE_CDP_PORT: "9222" }), ["9222"]);
	assert.deepEqual(configuredCdpPorts({ PI_COMPUTER_USE_CDP_PORTS: "9222, 9333,9222,bad,0,70000" }), ["9222", "9333"]);
	assert.deepEqual(configuredCdpPorts({ PI_COMPUTER_USE_CDP_PORT: "-1" }), []);
	assert.deepEqual(configuredCdpPorts({}), []);
});

test("process-argument discovery reads Chromium/Electron remote debugging ports read-only", () => {
	const ps = [
		"  101 /Applications/Visual Studio Code.app/Contents/MacOS/Electron --remote-debugging-port=9333 --type=renderer",
		"  202 /Applications/Scry.app/Contents/MacOS/Scry --remote-debugging-port 9444",
		"  303 /usr/bin/other --remote-debugging-port=0 --remote-debugging-port=99999",
	].join("\n");
	assert.deepEqual(parseCdpPortsFromPsOutput(ps), ["9333", "9444"]);
});

test("discoverCdpPorts prefers explicit configured ports over process scanning", async () => {
	resetCdpDiscoveryCache();
	assert.deepEqual(await discoverCdpPorts({ PI_COMPUTER_USE_CDP_PORT: "9222" }), ["9222"]);
	resetCdpDiscoveryCache();
	// Discovery disabled returns nothing instead of scanning.
	assert.deepEqual(await discoverCdpPorts({ PI_COMPUTER_USE_CDP_DISCOVERY: "0" }), []);
	resetCdpDiscoveryCache();
});

test("Electron/Chromium app hint includes browsers and common Electron apps, not JVM/Swing IDEs", () => {
	assert.equal(isElectronOrChromiumApp("Google Chrome", "com.google.Chrome"), true);
	assert.equal(isElectronOrChromiumApp("Visual Studio Code", "com.microsoft.VSCode"), true);
	assert.equal(isElectronOrChromiumApp("Cursor", "com.todesktop.230313mzl4w4u92"), true);
	assert.equal(isElectronOrChromiumApp("Any Electron App", "com.example.electron"), false);
	assert.equal(isElectronOrChromiumApp("TextEdit", "com.apple.TextEdit"), false);
	assert.equal(isElectronOrChromiumApp("IntelliJ IDEA", "com.jetbrains.intellij"), false);
});

test("CDP discovery preserves pid/port and filters to the requested process tree", () => {
	const ps = [
		"  101   1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron --remote-debugging-port=9333",
		"  150 101 /Applications/Visual Studio Code.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper",
		"  202   1 /Applications/Scry.app/Contents/MacOS/Scry --remote-debugging-port 9444",
	].join("\n");
	const snapshot = parseCdpDiscoveryFromPsOutput(ps);
	assert.deepEqual(snapshot.candidates, [
		{ pid: 101, ppid: 1, port: "9333" },
		{ pid: 202, ppid: 1, port: "9444" },
	]);
	assert.deepEqual(cdpPortsForProcessTree(snapshot, 101), ["9333"]);
	assert.deepEqual(cdpPortsForProcessTree(snapshot, 150), ["9333"], "descendant process shares its ancestor's debug port");
	assert.deepEqual(cdpPortsForProcessTree(snapshot, 999), []);
	assert.deepEqual(cdpPortsForProcessTree({ candidates: [{ port: "9222" }], processParents: new Map() }, 999), ["9222"], "explicit configured ports apply to any target");
});

test("window tab picking refuses unmatched titles instead of hijacking a lone tab", async () => {
	const pages = [{ id: "1", type: "page", title: "Other App", url: "https://example.test" }];
	assert.equal(await pickTab(pages, "Settings"), undefined);
});
