import assert from "node:assert/strict";
import test from "node:test";
import { herdrJobLabels, jobLabel } from "../extensions/herdr.ts";
import type { Job } from "../extensions/jobs.ts";

const env = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" };

function job(id: string, started: number, status: Job["status"] = "running"): Job {
	return {
		id,
		command: `${id}-command`,
		log: "/tmp/log",
		started,
		controller: new AbortController(),
		status,
		group: 1,
		watched: false,
	};
}

/** A Herdr stand-in that records the reports it was handed. */
function recorder() {
	const calls: string[][] = [];
	return {
		calls,
		runHerdr: (args: readonly string[]) => {
			calls.push([...args]);
		},
	};
}

test("the sidebar text names the oldest running job and how many run", () => {
	assert.equal(jobLabel([]), undefined);
	assert.equal(jobLabel([job("job2", 0)], 211_000), "● 1 job · job2 3m31s");
	assert.equal(jobLabel([job("job2", 0), job("job3", 60_000)], 211_000), "● 2 jobs · job2 3m31s");
});

test("a session outside a Herdr pane reports nothing", () => {
	assert.equal(herdrJobLabels({ env: {} }), undefined);
	assert.equal(herdrJobLabels({ env: { HERDR_PANE_ID: "w1:p1" } }), undefined);
	assert.deepEqual(Object.keys(herdrJobLabels({ env, runHerdr: () => {} }) ?? {}).sort(), ["dispose", "flush", "sync"]);
});

test("running jobs are reported as display-only labels that refresh while they run", async () => {
	const { calls, runHerdr } = recorder();
	let clock = 1_000_000;
	const labels = herdrJobLabels({ env, runHerdr, now: () => clock, refreshMs: 30_000, ttlMs: 120_000 });
	labels?.sync([]);
	await labels?.flush();
	assert.deepEqual(calls, [], "a session with no jobs never reports");

	labels?.sync([job("job2", clock - 211_000)]);
	await labels?.flush();
	assert.equal(calls.length, 1);
	const first = calls[0];
	assert.deepEqual(first.slice(0, 5), ["pane", "report-metadata", "w1:p1", "--source", "pi-background:herdr"]);
	assert.ok(first.includes("--state-label"), "labels must be reported as metadata");
	assert.ok(first.includes("idle=● 1 job · job2 3m31s"));
	// A pane whose state comes from Herdr's screen detection has no `herdr:pi` lifecycle source, and that
	// guard drops the labels there, so the report must not carry one.
	assert.ok(!first.includes("--applies-to-source"), "no source guard, or the labels never apply");
	assert.deepEqual(first.slice(first.indexOf("--agent"), first.indexOf("--agent") + 2), ["--agent", "pi"]);
	assert.ok(first.includes("done=● 1 job · job2 3m31s"));
	assert.ok(first.includes("working=● 1 job · job2 3m31s"));
	assert.ok(first.includes("unknown=● 1 job · job2 3m31s"), "an unknown pane keeps its job text");
	assert.ok(!first.includes("blocked=● 1 job · job2 3m31s"), "a block must stay visible");
	assert.deepEqual(first.slice(first.indexOf("--ttl-ms"), first.indexOf("--ttl-ms") + 2), ["--ttl-ms", "120000"]);

	// The one-second ticker keeps calling in; only one report goes out per refresh window
	clock += 1_000;
	labels?.sync([job("job2", clock - 212_000)]);
	await labels?.flush();
	assert.equal(calls.length, 1);

	clock += 30_000;
	labels?.sync([job("job2", clock - 242_000)]);
	await labels?.flush();
	assert.equal(calls.length, 2, "a long job refreshes its own label and TTL");
	assert.ok(calls[1].includes("idle=● 1 job · job2 4m2s"));

	// A new job is reported at once instead of waiting for the refresh
	labels?.sync([job("job2", clock - 242_000), job("job3", clock)]);
	await labels?.flush();
	assert.equal(calls.length, 3);
	assert.ok(calls[2].includes("idle=● 2 jobs · job2 4m2s"));
});

test("the labels are cleared when the last job ends and when the session shuts down", async () => {
	const { calls, runHerdr } = recorder();
	let clock = 5_000_000;
	const labels = herdrJobLabels({ env, runHerdr, now: () => clock });
	labels?.sync([job("job1", clock - 1_000)]);
	await labels?.flush();
	assert.equal(calls.length, 1);

	clock += 1_000;
	labels?.sync([]);
	await labels?.flush();
	assert.equal(calls.length, 2);
	assert.equal(calls[1].at(-2), "--seq");
	assert.ok(calls[1].includes("--clear-state-labels"));
	assert.ok(!calls[1].includes("--state-label"));

	labels?.sync([]);
	await labels?.flush();
	assert.equal(calls.length, 2, "clearing twice is pointless");

	labels?.sync([job("job4", clock)]);
	await labels?.flush();
	assert.equal(calls.length, 3);
	labels?.dispose();
	labels?.dispose();
	await labels?.flush();
	assert.equal(calls.length, 4, "shutdown clears whatever was shown, once");
	assert.ok(calls[3].includes("--clear-state-labels"));
	labels?.sync([job("job5", clock)]);
	await labels?.flush();
	assert.equal(calls.length, 4, "a disposed reporter stays silent");
});