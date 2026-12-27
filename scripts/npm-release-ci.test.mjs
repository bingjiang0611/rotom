import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {checkAdvance, matchCandidate, pollRegistry, validateRequest, validateRun} from "./npm-release-ci.mjs";

const manifest = JSON.parse(readFileSync(new URL("../rotom/package.json", import.meta.url)));
const version = manifest.version, sha = "b".repeat(40);
const request = {version, sha, tag:"latest", mode:"publish", candidate:"123"};
const repository = {full_name:"bingjiang0611/rotom"};
const run = {
	repository, head_repository:repository, actor:{login:"bingjiang0611"}, event:"workflow_dispatch",
	head_sha:sha, head_branch:"main", run_attempt:1, id:123, conclusion:"success",
	path:".github/workflows/npm-release.yml", display_title:"prepare " + version + " latest",
};

test("dispatch requires explicit tag and exact frozen public manifest", () => {
	validateRequest(request, manifest);
	validateRequest({...request, mode:"prepare", candidate:""}, manifest);
	validateRequest({...request, mode:"rehearse", candidate:""}, manifest);
	assert.throws(() => validateRequest({...request, mode:"rehearse"}, manifest));
	assert.throws(() => validateRequest({...request, mode:"rehearse", tag:"next", candidate:""}, manifest));
	validateRequest({...request, mode:"verify"}, manifest);
	for (const change of [{sha:"main"}, {version:"1.2.3/../x"}, {candidate:""}, {candidate:"-1"}, {candidate:"42\n"},
		{mode:"prepare"}, {mode:"retry"}, {tag:""}, {tag:"--access"}, {tag:"latest\n"}, {tag:"x; echo"}]) {
		assert.throws(() => validateRequest({...request, ...change}, manifest));
	}
	for (const change of [{version:"0.0.0-test"}, {name:"elsewhere"}, {private:true}, {repository:{url:"https://example.com"}},
		{publishConfig:{access:"public", registry:"https://example.com"}}]) {
		assert.throws(() => validateRequest(request, {...manifest, ...change}));
	}
});

test("candidate must be an original successful owner dispatch for this SHA, workflow, tag and repository", () => {
	validateRun(run, request);
	for (const change of [{id:124}, {run_attempt:2}, {actor:{login:"other"}}, {conclusion:"failure"}, {event:"pull_request"},
		{head_branch:"topic"}, {head_repository:{full_name:"other/rotom"}}, {head_sha:"c".repeat(40)},
		{display_title:"prepare " + version + " next"}, {display_title:"rehearse " + version + " latest"},
		{path:".github/workflows/other.yml"}]) {
		assert.throws(() => validateRun({...run, ...change}, request));
	}
});

test("candidate promotion binds installed bytes to clean source, run and publication intent", () => {
	const artifact = {name:manifest.name, version, bytes:5500, sha256:"a", shasum:"b", integrity:"c"};
	const proof = {...artifact, run:"123", tag:"latest", commit:sha, files:13, unpackedBytes:9100};
	const stamp = {commit:sha, dirty:false};
	matchCandidate(request, proof, artifact, stamp);
	for (const change of [{commit:"0".repeat(40)}, {run:"124"}, {tag:"other"}, {version:"0.0.0-beta"}, {files:0},
		{bytes:1}, {unpackedBytes:null}, {sha256:"changed"}, {shasum:"changed"}, {integrity:"changed"}]) {
		assert.throws(() => matchCandidate(request, {...proof, ...change}, artifact, stamp));
	}
	assert.throws(() => matchCandidate(request, proof, artifact, {...stamp, dirty:true}));
	assert.throws(() => matchCandidate(request, proof, artifact, {...stamp, commit:"f".repeat(40)}));
});

test("latest only moves forward using numeric components", () => {
	checkAdvance("1.10.0","1.9.22");
	for (const version of ["1.9.22", "1.0.100", "1.10.0-beta", "2.00.1"]) assert.throws(() => checkAdvance(version,"1.9.22"));
});

test("poll only visibility delays, stop on changed bytes, and leave timeouts unverified", async () => {
	let count = 0;
	const result = await pollRegistry(async () => {
		if (++count === 1) throw new Error("published version returned HTTP 404");
		if (count === 2) throw new Error("dist-tag latest does not point to 0.6.2");
		return {verified:true};
	}, async () => {}, 3);
	assert.equal(result.verified, true);
	let pauses = 0;
	await assert.rejects(pollRegistry(async () => { throw new Error("tarball bytes differ"); }, () => pauses++), /differ/);
	assert.equal(pauses, 0);
	await assert.rejects(pollRegistry(async () => { throw new Error("HTTP 404"); }, () => pauses++, 2), /404/);
	assert.equal(pauses, 1);
});
