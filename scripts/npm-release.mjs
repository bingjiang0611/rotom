#!/usr/bin/env node
// Maintainer entry point. No npm credential is read or sent by this process.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {validateRequest, validateRun} from "./npm-release-ci.mjs";

const [mode, version, tag, existing = "", ...rest] = process.argv.slice(2);
const repo = "bingjiang0611/rotom";
const git = (...args) => execFileSync("git", args, {encoding:"utf8"}).trim();
const sha = git("rev-parse", "HEAD");
const request = {version, tag, sha, mode, candidate: existing};
assert.equal(rest.length, 0);
assert.ok(["rehearse", "prepare", "publish", "verify"].includes(mode), "usage: node scripts/npm-release.mjs rehearse|prepare|publish|verify VERSION TAG [PREPARE_RUN_ID]");
validateRequest(mode === "publish" && !existing ? {...request, mode:"prepare"} : request,
	JSON.parse(readFileSync("rotom/package.json", "utf8")));

function api(path, body) {
	const args = ["api", "-H", "X-GitHub-Api-Version: 2026-03-10", "repos/" + repo + "/" + path];
	if (body) args.push("--method", "POST", "--input", "-");
	return JSON.parse(execFileSync("gh", args, {encoding:"utf8", input: JSON.stringify(body)}));
}

function dispatch(action, candidate = "") {
	assert.equal(api("commits/main").sha, sha, "run from the frozen public main checkout");
	const result = api("actions/workflows/npm-release.yml/dispatches", {
		ref: "main", inputs: {mode: action, version, tag, sha, candidate},
	});
	assert.ok(Number.isSafeInteger(result.workflow_run_id), "Check GitHub before sending another dispatch");
	const id = String(result.workflow_run_id);
	console.log(action, result.html_url);
	execFileSync("gh", ["run", "watch", id, "--repo", repo, "--exit-status", "--interval", "20", "--compact"], {stdio:"inherit"});
	const run = api("actions/runs/" + id);
	assert.equal(run.conclusion, "success");
	assert.equal(run.head_sha, sha);
	if (action === "rehearse") {
		const {jobs} = api("actions/runs/" + id + "/jobs");
		assert.ok(jobs.some(job => job.name === "prepare" && job.conclusion === "success"));
		assert.ok(jobs.filter(job => ["publish","record"].includes(job.name)).every(job => job.conclusion === "skipped"));
		assert.equal(api("actions/runs/" + id + "/artifacts").total_count, 0);
	} else if (action === "prepare") {
		validateRun(run, {...request, candidate:id});
		const {artifacts} = api("actions/runs/" + id + "/artifacts");
		assert.ok(artifacts.some(file => file.name === "npm-candidate" && !file.expired), "missing accepted package");
	} else {
		const record = api("git/ref/tags/v" + version);
		assert.equal(record.object.type, "tag");
		const commit = api("git/tags/" + record.object.sha).object.sha;
		assert.equal(api("commits/" + commit).parents[0].sha, sha);
		assert.ok(["ahead", "identical"].includes(api("compare/" + commit + "...main").status));
		console.log("Verified release record", commit);
	}
	return id;
}

if (mode === "publish") dispatch("publish", existing || dispatch("prepare"));
else dispatch(mode, existing);
