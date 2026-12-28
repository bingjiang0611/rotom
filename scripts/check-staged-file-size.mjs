#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { basename, extname } from "node:path";

// A cheap size budget, not a tokenizer: 5,000 estimated tokens = 20,000 bytes.
const maxBytes = 20_000;
const lockfiles = new Set([
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"pnpm-lock.yaml",
	"Package.resolved",
	"Cargo.lock",
	"flake.lock",
]);
const generatedFiles = new Set([
	"packages/rotom-pi/packages/ai/src/models.generated.ts",
	"packages/rotom-pi/packages/coding-agent/examples/extensions/doom-overlay/doom/build/doom.js",
	"packages/rotom-pi/packages/coding-agent/src/core/export-html/vendor/highlight.min.js",
	"packages/rotom-pi/packages/coding-agent/src/core/export-html/vendor/marked.min.js",
]);
const binaryExtensions = new Set([".png", ".jpg", ".tgz", ".node", ".wasm"]);
// Files the maintainer decided to keep oversized (2026-11-04): the two native and
// bridge sources that carry the whole bridge surface. The root CLAUDE.md left this
// list on 2026-11-12 once its domain contracts moved to docs/agent/contracts/.
// Exempt here means "already decided", not "too big to split".
const oversizedByDecision = new Set([
	// 2026-11-11: the user-facing usage guide is one continuous document; splitting
	// it would scatter one provider walkthrough across files. It only grew past the
	// budget long after the hook existed, so it joins the decided exemptions.
	"docs/usage.md",
	"packages/rotom-computer-use/src/bridge.ts",
	"packages/rotom-computer-use/native/macos/bridge.swift",
	// 2026-11-10: the ai type surface and the faux provider mirror upstream shapes
	// one field at a time; splitting either fragments an import path for every
	// caller instead of separating a responsibility.
	"packages/rotom-pi/packages/ai/src/types.ts",
	"packages/rotom-pi/packages/ai/src/providers/faux.ts",
	// 2026-11-25: the upstream AgentSession (about 174 KB) owns every compaction trigger; the
	// failed-compaction backoff lives in its own module and only hooks in here. Splitting the
	// upstream class would fork it from Pi for every future merge. The user asked for this fix.
	"packages/rotom-pi/packages/coding-agent/src/core/agent-session.ts",
	// 2026-12-28: upstream TUI selection copies screen rows. Source-line copy metadata lives in
	// copy-lines.ts; Text/Markdown and TuiAltScreen only record and consume it. Splitting these
	// upstream files would fork them further from Pi for a small selection-copy fix.
	"packages/rotom-pi/packages/tui/src/components/markdown.ts",
	"packages/rotom-pi/packages/tui/src/tui.ts",
	"packages/rotom-pi/packages/tui/src/tui-alt-screen.ts",
	// 2026-12-05: the Chrome MV3 relay service worker (about 159 KB) already delegates new
	// domain logic into focused sibling modules (e.g. observation-ranking.js) and keeps only
	// orchestration wiring here. Maintainer approved keeping it exempt from forced slicing.
	"rotom/extensions/browser/chrome-extension/service-worker.js",
	// 2026-12-14: pre-existing upstream-derived pi-subagents run modules (30–252 KB) carry
	// only thin wiring hooks to the focused src/runs/shared/time-budget.ts module; slicing
	// them would heavily fork upstream pi-subagents for future merges.
	"packages/rotom-subagents/src/runs/background/subagent-runner.ts",
	"packages/rotom-subagents/src/runs/foreground/execution.ts",
	"packages/rotom-subagents/src/runs/background/async-execution.ts",
	"packages/rotom-subagents/src/runs/background/subagent-wait.ts",
	"packages/rotom-subagents/src/runs/background/run-status.ts",
	"packages/rotom-subagents/src/runs/background/async-status.ts",
	// 2026-12-16: these extension/background files were already over budget on
	// origin/main (index.ts 38 KB, rpc.ts 25 KB, inspect-rpc.ts 22 KB,
	// result-watcher.ts 32 KB). The host-protocol change adds bounded handlers and
	// ledger wiring only; slicing them now would fork upstream-derived modules more
	// than the feature justifies. Revisit when the upstream files are next merged.
	// CHANGELOG is an append-only release log, like docs/usage.md.
	"packages/rotom-subagents/src/extension/index.ts",
	"packages/rotom-subagents/src/extension/rpc.ts",
	"packages/rotom-subagents/src/runs/background/inspect-rpc.ts",
	"packages/rotom-subagents/src/runs/background/result-watcher.ts",
	"packages/rotom-subagents/CHANGELOG.md",
]);

function git(args, input) {
	return execFileSync("git", args, {
		encoding: "utf8",
		input,
		maxBuffer: 16 * 1024 * 1024,
	});
}

// Raw, NUL-delimited records provide index blob IDs without reading the worktree.
// Disable rename detection so renames/copies are checked as additions, including
// a previously exempt generated file renamed into hand-written source.
const records = git([
	"diff",
	"--cached",
	"--raw",
	"--no-abbrev",
	"--no-renames",
	"--diff-filter=ACMT",
	"-z",
]).split("\0");
const files = [];
for (let index = 0; index < records.length - 1; index += 2) {
	const [, mode, , oid] = records[index].split(" ");
	const path = records[index + 1];
	// Symlinks and submodules are not authored file contents.
	if (!["100644", "100755"].includes(mode)) continue;
	if (
		lockfiles.has(basename(path)) ||
		generatedFiles.has(path) ||
		oversizedByDecision.has(path) ||
		binaryExtensions.has(extname(path))
	)
		continue;
	files.push({ path, oid });
}

if (files.length > 0) {
	const sizes = git(
		["cat-file", "--batch-check=%(objectsize)"],
		files.map((file) => file.oid).join("\n") + "\n",
	)
		.trim()
		.split("\n");
	// Approved Pi v1.12.0 import, including Rotom's merged sources. Pin the
	// complete staged subtree so even a one-byte follow-up gets the usual check.
	const piRoot = "packages/rotom-pi/";
	const reviewedPiTree = "a2543c27bff2ecf2fe80e91b879a6be1598c5a61";
	let reviewedPi;
	const oversized = files.flatMap((file, index) => {
		const bytes = Number(sizes[index]);
		if (!Number.isSafeInteger(bytes) || bytes < 0)
			throw new Error(
				`Cannot read staged blob size: ${JSON.stringify(file.path)}`,
			);
		if (bytes <= maxBytes) return [];
		if (file.path.startsWith(piRoot)) {
			reviewedPi ??= git(["write-tree", `--prefix=${piRoot}`]).trim() === reviewedPiTree;
			if (reviewedPi) return [];
		}
		return [{ ...file, bytes }];
	});
	if (oversized.length > 0) {
		console.error(
			"Commit blocked: staged files exceed 5,000 estimated tokens (20,000 bytes; tokens ≈ bytes / 4).",
		);
		for (const file of oversized) {
			console.error(
				`  ${JSON.stringify(file.path)}: ${file.bytes} bytes, ≈${Math.ceil(file.bytes / 4)} tokens`,
			);
		}
		console.error("\nSplit by responsibility, not arbitrary line counts:");
		console.error(
			"- Extract a cohesive component, domain operation, or test suite into a focused file.",
		);
		console.error(
			"- Reuse existing modules; keep related logic together and avoid circular imports or wrapper-only files.",
		);
		console.error(
			"- Update imports and tests, verify behavior, then git add the split files and commit again.",
		);
		console.error(
			"Checks use the complete staged version, not the worktree or just added lines. Existing large files are not grandfathered.",
		);
		process.exitCode = 1;
	}
}
