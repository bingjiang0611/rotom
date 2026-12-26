import assert from "node:assert/strict";
import test from "node:test";
import { jobDetails } from "../extensions/jobs.ts";

test("jobDetails reports each lifecycle state and omits an unproven exit code", () => {
	const started = 1_000;
	assert.deepEqual(jobDetails({ id: "job1", status: "running", started }, 5_000), { id: "job1", state: "running", elapsed: "4s" });
	assert.deepEqual(jobDetails({ id: "job2", status: "exited", exitCode: 0, started, ended: 61_000 }, 90_000), { id: "job2", state: "exited", exitCode: 0, elapsed: "1m0s" });
	const failed = jobDetails({ id: "job3", status: "failed", exitCode: null, started, ended: started + 3_000 }, 0);
	assert.deepEqual(failed, { id: "job3", state: "failed", elapsed: "3s" });
	assert.equal("exitCode" in failed, false, "a null exit code is unknown, not zero");
	assert.deepEqual(jobDetails({ id: "job4", status: "killed", started, ended: started + 1_000 }), { id: "job4", state: "killed", elapsed: "1s" });
});
