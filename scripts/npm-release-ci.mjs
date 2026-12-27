import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspectArtifact, PACKAGE_NAME, preflightRelease, REGISTRY, verifyRelease } from "./npm-release-handoff.mjs";
import { parseBuildInfo } from "../rotom/runtime/build-info.mjs";

const repo = "bingjiang0611/rotom";
const remote = "https://github.com/" + repo + ".git";
const read = path => JSON.parse(readFileSync(path, "utf8"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const github = path => JSON.parse(execFileSync("gh", ["api", "repos/" + repo + "/" + path], { encoding: "utf8" }));
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function validateRequest({version, tag, sha, mode, candidate}, manifest) {
	assert.match(version, stable);
	assert.match(tag, /^[a-z][a-z0-9_-]{0,31}$/u);
	assert.match(sha, /^[a-f0-9]{40}$/u);
	assert.ok(["prepare", "rehearse", "publish", "verify"].includes(mode));
	if (mode === "rehearse") assert.equal(tag, "latest");
	if (mode === "prepare" || mode === "rehearse") assert.equal(candidate, "");
	else assert.match(candidate, /^[1-9]\d{0,19}$/u);
	assert.equal(manifest.name, PACKAGE_NAME);
	assert.equal(manifest.version, version);
	assert.equal(manifest.repository.url, "git+" + remote);
	assert.equal(manifest.license, "UNLICENSED");
	assert.equal(manifest.private, false);
	assert.equal(manifest.publishConfig.access, "public");
	assert.equal(manifest.publishConfig.registry, REGISTRY);
}

export function validateRun(run, request) {
	assert.equal(run.repository.full_name, repo);
	assert.equal(run.head_repository.full_name, repo);
	assert.equal(run.path, ".github/workflows/npm-release.yml");
	assert.equal(run.event, "workflow_dispatch");
	assert.equal(run.actor.login, "bingjiang0611");
	assert.equal(run.run_attempt, 1);
	assert.equal(run.head_branch, "main");
	assert.equal(run.head_sha, request.sha);
	assert.equal(String(run.id), request.candidate);
	assert.equal(run.conclusion, "success");
	assert.equal(run.display_title, "prepare " + request.version + " " + request.tag);
}

export function checkAdvance(version, previous) {
	assert.match(version, stable);
	assert.match(previous, stable);
	const a = version.split(".").map(BigInt), b = previous.split(".").map(BigInt);
	const i = a.findIndex((n, index) => n !== b[index]);
	assert.ok(i >= 0 && a[i] > b[i], "refusing an equal or older version");
}

export function matchCandidate({version, tag, sha, candidate}, proof, artifact, stamp) {
	assert.equal(proof.version, version);
	assert.equal(proof.tag, tag);
	assert.equal(proof.commit, sha);
	assert.equal(proof.run, candidate);
	assert.equal(stamp.commit, sha);
	assert.equal(stamp.dirty, false);
	assert.equal(artifact.name, PACKAGE_NAME);
	assert.equal(artifact.version, version);
	for (const field of ["bytes", "sha256", "integrity", "shasum"]) assert.equal(proof[field], artifact[field]);
	assert.ok(Number.isSafeInteger(proof.files) && proof.files > 0);
	assert.ok(Number.isSafeInteger(proof.unpackedBytes) && proof.unpackedBytes > 0);
}

function requireHead({sha, version, mode}) {
	assert.equal(git("rev-parse", "HEAD"), sha);
	assert.equal(git("status", "--porcelain"), "");
	const tags = mode === "rehearse" ? [] : ["refs/tags/v" + version];
	assert.equal(git("ls-remote", remote, "refs/heads/main", ...tags), sha + "\trefs/heads/main",
		"main moved or the release tag already exists");
	assert.ok(existsSync("docs/releases/" + version + ".md"), "missing release notes");
}

export async function pollRegistry(verify, pause = wait, attempts = 40) {
	for (let n = 1; ; n++) {
		try { return await verify(); }
		catch (error) {
			if (n >= attempts || !/HTTP (404|429|5\d\d)|dist-tag .* does not point|fetch failed|timed out/i.test(error.message)) throw error;
			console.log("Waiting for public registry confirmation. Do not resubmit.", n);
			await pause(45000);
		}
	}
}

async function main(command) {
	const { VERSION: version, DIST_TAG: tag, EXPECTED_SHA: sha, MODE: mode, CANDIDATE: candidate, GITHUB_RUN_ID: run } = process.env;
	const request = {version, tag, sha, mode, candidate};
	validateRequest(request, read("rotom/package.json"));
	requireHead(request);
	if (command === "guard") {
		if (mode === "verify" || mode === "publish") validateRun(github("actions/runs/" + candidate), request);
		if (mode === "publish") {
			const previous = github("deployments?environment=npm-production&sha=" + sha);
			assert.deepEqual(previous, [], "Previous deployment exists. Use verify, never repeat publish.");
		}
		if (mode !== "verify") {
			const root = await fetch(REGISTRY + "/" + encodeURIComponent(PACKAGE_NAME), { redirect: "error", cache: "no-store" });
			assert.equal(root.status, 200);
			const metadata = await root.json();
			assert.equal(metadata.name, PACKAGE_NAME);
			if (mode === "rehearse") return assert.equal(metadata["dist-tags"].latest, version);
			assert.ok(!Object.hasOwn(metadata.versions, version), "version already published");
			if (tag === "latest") checkAdvance(version, metadata["dist-tags"].latest);
		}
		return;
	}
	const dir = resolve(process.env.RELEASE_DIR);
	const file = resolve(dir, "rotom.tgz");
	const artifact = inspectArtifact(file);
	const stamp = parseBuildInfo(execFileSync("tar", ["-xzOf", file, "package/build-info.json"], {encoding:"utf8"}));
	const proofPath = resolve(dir, "candidate.json");
	if (command === "seal") {
		assert.equal(mode, "prepare");
		const {files, unpackedBytes} = read(resolve(dir, "../installed.json"));
		const {artifact: _path, ...details} = await preflightRelease(file, tag);
		const proof = {...details, commit: sha, run, files, unpackedBytes};
		matchCandidate({...request, candidate: run}, proof, artifact, stamp);
		writeFileSync(proofPath, JSON.stringify(proof, null, 2) + "\n", {flag:"wx"});
		console.log(proof);
		return;
	}
	const proof = read(proofPath);
	matchCandidate(request, proof, artifact, stamp);
	if (command === "preflight") {
		assert.equal(mode, "publish");
		const now = await preflightRelease(file, tag);
		assert.equal(now.currentTag, proof.currentTag, "registry tag changed after acceptance");
		if (tag === "latest") checkAdvance(version, now.currentTag);
		requireHead(request);
		return;
	}
	assert.equal(command, "record");
	assert.ok(mode === "publish" || mode === "verify");
	const result = await pollRegistry(() => verifyRelease(file, tag));
	assert.equal(result.verified, true);
	requireHead(request);
	const record = {
		name: PACKAGE_NAME, version, tag, commit: sha, previousTag: proof.currentTag,
		files: proof.files, unpackedBytes: proof.unpackedBytes, bytes: result.bytes,
		sha256: result.sha256, integrity: result.integrity, shasum: result.shasum, tarball: result.tarball,
		acceptanceRun: candidate, verificationRun: run, verified: true, verifiedAt: new Date().toISOString(),
		checks: ["public audit", "check:pi", "distribution", "fresh and upgrade byte comparison", "uninstall",
			"default and full smoke", "check-personal", "registry byte comparison"],
	};
	writeFileSync("docs/agent/npm-" + version + "-verification.json", JSON.stringify(record, null, 2) + "\n", {flag:"wx"});
	console.log(record);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2]);
