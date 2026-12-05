// snapshot_visible completeness: a filtered miss is not a page-wide absence.
//
// The relay already marks a truncated AX scan and a truncated match list. These tests
// pin the part that matters for `until: absent` style reasoning: the markers must be
// forced, must survive validation, and cannot be dropped while the observation claims to
// be complete.

import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeBrowserObservationV1 } from "./browser-relay-sanitize.ts";

// The relay keeps its own cap private; probe it by growing the page until the model view stops.
const MAX_MODEL_NODES = 1_000;

function observation(overrides = {}) {
	return {
		schemaVersion: 1,
		kind: "rotom-browser-observation",
		tabName: "main",
		tabId: 7,
		documentGeneration: 3,
		observationEpoch: 11,
		url: "https://example.test/path",
		origin: "https://example.test",
		title: "Example",
		status: "complete",
		nodes: [],
		truncated: false,
		contentCoverage: "rendered-dom",
		contentComplete: false,
		...overrides,
	};
}

const selection = (overrides = {}) => ({ text: "Save", role: "button", sourceNodes: 0, scannedAxNodes: 5000, scanTruncated: false, matchesTruncated: false, ...overrides });

test("snapshot_visible: an empty filtered result keeps its scan-truncation marker", () => {
	const sanitized = sanitizeBrowserObservationV1(observation({ nodes: [], truncated: true, selection: selection({ scanTruncated: true }) }));
	assert.equal(sanitized.nodes.length, 0);
	assert.equal(sanitized.truncated, true, "a truncated scan must keep the observation truncated");
	assert.equal(sanitized.selection?.scanTruncated, true);
	assert.equal(sanitized.contentComplete, false, "a truncated scan can never look complete");
});

test("snapshot_visible: truncation cannot be dropped while the scan hit the budget", () => {
	// The relay's own evidence shape: selection truncated but `truncated` reset to false
	// would read as "nothing matched", which is exactly the false absence to reject.
	assert.throws(() => sanitizeBrowserObservationV1(observation({ truncated: false, selection: selection({ scanTruncated: true }) })), /selection evidence 无效/u);
	assert.throws(() => sanitizeBrowserObservationV1(observation({ truncated: false, selection: selection({ matchesTruncated: true }) })), /selection evidence 无效/u);
	// A truncated selection cannot claim complete DOM coverage either.
	assert.throws(() => sanitizeBrowserObservationV1(observation({
		truncated: true,
		contentCoverage: "scroll-end",
		contentComplete: true,
		selection: selection({ scanTruncated: true }),
	})), /selection evidence 无效/u);
});

test("snapshot_visible: a node page beyond the model budget forces matchesTruncated", () => {
	const nodes = Array.from({ length: MAX_MODEL_NODES + 1 }, (_unused, index) => ({ ref: `ax_r_1_${index}`, role: "button", name: `Button ${index}` }));
	const sanitized = sanitizeBrowserObservationV1(observation({ nodes, truncated: false, selection: selection({ sourceNodes: nodes.length }) }));
	assert.equal(sanitized.nodes.length, MAX_MODEL_NODES);
	assert.equal(sanitized.truncated, true);
	assert.equal(sanitized.selection?.matchesTruncated, true, "omitting nodes must mark the match list as truncated");
	assert.equal(sanitized.contentComplete, false);
});

test("snapshot_visible: a complete filtered scan still reports no truncation", () => {
	const sanitized = sanitizeBrowserObservationV1(observation({ nodes: [], truncated: false, selection: selection({ scannedAxNodes: 42 }) }));
	assert.equal(sanitized.truncated, false);
	assert.equal(sanitized.selection?.scanTruncated, false);
	assert.equal(sanitized.selection?.matchesTruncated, false);
});