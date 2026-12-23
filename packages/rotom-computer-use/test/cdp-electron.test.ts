import assert from "node:assert/strict";
import test from "node:test";
import {
	configuredCdpPorts,
	discoverCdpPorts,
	parseCdpPortsFromPsOutput,
	resetCdpDiscoveryCache,
} from "../src/cdp.ts";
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

test("discoverCdpPorts prefers explicit configured ports over process scanning", () => {
	resetCdpDiscoveryCache();
	assert.deepEqual(discoverCdpPorts({ PI_COMPUTER_USE_CDP_PORT: "9222" }), ["9222"]);
	resetCdpDiscoveryCache();
	// Discovery disabled returns nothing instead of scanning.
	assert.deepEqual(discoverCdpPorts({ PI_COMPUTER_USE_CDP_DISCOVERY: "0" }), []);
	resetCdpDiscoveryCache();
});

test("Electron/Chromium app hint includes browsers and common Electron apps", () => {
	assert.equal(isElectronOrChromiumApp("Google Chrome", "com.google.Chrome"), true);
	assert.equal(isElectronOrChromiumApp("Visual Studio Code", "com.microsoft.VSCode"), true);
	assert.equal(isElectronOrChromiumApp("Cursor", "com.todesktop.230313mzl4w4u92"), true);
	assert.equal(isElectronOrChromiumApp("Any Electron App", "com.example.electron"), false);
	assert.equal(isElectronOrChromiumApp("TextEdit", "com.apple.TextEdit"), false);
});
