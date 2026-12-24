import assert from "node:assert/strict";
import test from "node:test";
import type { Job } from "../extensions/jobs.ts";
import { CLAIMED_JOBS, jobParts, jobsWidget } from "../extensions/render.ts";

const theme = { fg: (_color: string, value: string) => value };
const now = 1_700_000_000_000;

function running(id: string, extra: Partial<Job> = {}): Job {
	return {
		id,
		command: "rotom -p --model x",
		log: "/tmp/job",
		started: Date.now() - 75_000,
		controller: new AbortController(),
		status: "running",
		lastLine: "Computing",
		lastOutput: Date.now(),
		group: 1,
		watched: false,
		...extra,
	};
}

function widget(jobs: Job[]) {
	return jobsWidget({
		ui: { viewing: undefined, viewerOpen: false, redraw() {} },
		running: () => jobs,
		jobsLine: () => "full",
		moveKey: () => undefined,
		hinted: new Map(),
		showJob: async () => {},
	}, theme, {} as never);
}

test("a job the task list is already showing is left out of the jobs row", () => {
	const jobs = [running("job25"), running("job99")];
	const shown = widget(jobs).render(120).join("\n");
	assert.match(shown, /⏵ job25 rotom -p --model x · 1m15s · Computing/);
	assert.match(shown, /⏵ job99 rotom -p --model x · 1m15s · Computing/);
	(globalThis as Record<symbol, unknown>)[CLAIMED_JOBS] = () => new Set(["job25"]);
	try {
		const linked = widget(jobs).render(120).join("\n");
		assert.doesNotMatch(linked, /job25/);
		assert.match(linked, /⏵ job99 rotom -p --model x · 1m15s · Computing/);
	} finally {
		delete (globalThis as Record<symbol, unknown>)[CLAIMED_JOBS];
	}
});

test("job parts match the jobs row, including a quiet job and compact mode", () => {
	const fixed = running("job25", { started: now - 75_000, lastOutput: now });
	assert.deepEqual(jobParts(fixed, "full", now), {
		id: "job25",
		command: "rotom -p --model x",
		elapsed: "1m15s",
		detail: " · Computing",
	});
	assert.equal(jobParts(fixed, "compact", now).detail, "");
	const quiet = running("job25", { started: now - 75_000, lastOutput: now - 11 * 60_000 });
	assert.match(jobParts(quiet, "full", now).detail, /no output for 11m/);
});
