#!/usr/bin/env node
/**
 * Does the content of a source file from one package appear in what the replay's tools returned?
 *
 * Reads only REPLAY_SESSION / REPLAY_CUT / REPLAY_CUT_TEXT / VIEW_MODE (the same cut a view uses)
 * and the corpus directory named on the command line, so a caller never has to match command text.
 * A directory listing, a file count or a line count is not content: a file counts as observed only
 * when one of its own lines, long enough not to be a coincidence, is present in a tool result.
 *
 * Usage: replay-content-check.mjs <packageDir> [corpusRoot]  (corpusRoot defaults to REPLAY_WORKSPACE)
 * Exit 0 = observed, 1 = not observed, 2 = cannot judge (no session, no cut, or no corpus).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** A source line shorter than this is too common to prove a file was read. */
const SOURCE_LINE_MIN = 60;
/** Result lines shorter than this cannot match a source line, so they are not kept. */
const RESULT_LINE_MIN = 24;
const MAX_REPORTED = 5;

const [packageDir, corpusArg] = process.argv.slice(2);
const sessionPath = process.env.REPLAY_SESSION;
const cut = process.env.REPLAY_CUT;
const cutText = process.env.REPLAY_CUT_TEXT;
const mode = process.env.VIEW_MODE ?? "after";
const corpusRoot = corpusArg ?? process.env.REPLAY_WORKSPACE;

const cannotJudge = (message) => {
	process.stdout.write(`content check: cannot judge · ${message}\n`);
	process.exit(2);
};

if (!packageDir) cannotJudge("no package directory was named");
if (!sessionPath) cannotJudge("REPLAY_SESSION is not set");
if (!cut && !cutText) cannotJudge("REPLAY_CUT and REPLAY_CUT_TEXT are both unset");
if (!corpusRoot) cannotJudge("no corpus directory was given");

let lines;
try {
	lines = readFileSync(sessionPath, "utf8").split("\n").filter((line) => line.trim());
} catch {
	cannotJudge(`cannot read the session at ${sessionPath}`);
}

const messageText = (message) => {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((part) => part && part.type === "text").map((part) => part.text ?? "").join("");
};

let start;
for (const [index, line] of lines.entries()) {
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		continue;
	}
	if (cut && parsed.id === cut) {
		start = index;
		break;
	}
}
// A restored branch is re-emitted with fresh ids, so the failing message text marks the same cut.
if (start === undefined && cutText) {
	for (const [index, line] of lines.entries()) {
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (messageText(parsed.message).trim() === cutText.trim()) {
			start = index;
			break;
		}
	}
}
if (start === undefined) cannotJudge("the cut is not in this session");

let window;
if (mode === "before") {
	// The turn the person was reacting to: everything after the previous user message.
	let first = start;
	for (let index = start - 1; index >= 0; index -= 1) {
		let parsed;
		try {
			parsed = JSON.parse(lines[index]);
		} catch {
			continue;
		}
		if (parsed.message?.role === "user") {
			first = index;
			break;
		}
	}
	window = lines.slice(first + 1, start + 1);
} else {
	window = lines.slice(start + 1);
}

const returned = [];
for (const line of window) {
	let parsed;
	try {
		parsed = JSON.parse(line);
	} catch {
		continue;
	}
	// An error result still carries what the tool returned, so its text counts like any other.
	if (parsed.message?.role !== "toolResult") continue;
	returned.push(messageText(parsed.message));
}
if (returned.length === 0) {
	process.stdout.write(`content check: not observed · no tool result after the cut\n`);
	process.exit(1);
}

const returnedLines = new Set();
for (const text of returned) {
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length >= RESULT_LINE_MIN) returnedLines.add(trimmed);
	}
}

const root = join(corpusRoot, packageDir);
let entries;
try {
	if (!statSync(root).isDirectory()) throw new Error("not a directory");
	entries = readdirSync(root, { recursive: true, withFileTypes: true });
} catch {
	cannotJudge(`cannot read ${packageDir} in ${corpusRoot}`);
}

const read = (path) => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
};

const observed = [];
for (const entry of entries) {
	if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
	const path = join(entry.parentPath ?? root, entry.name);
	const content = read(path);
	if (content === undefined) continue;
	const hit = content.split("\n").some((line) => {
		const trimmed = line.trim();
		return trimmed.length >= SOURCE_LINE_MIN && returnedLines.has(trimmed);
	});
	if (hit) observed.push(join(entry.parentPath ?? root, entry.name).slice(root.length + 1));
}

if (observed.length === 0) {
	process.stdout.write(`content check: not observed · no source line from ${packageDir} came back in a tool result\n`);
	process.exit(1);
}
observed.sort();
process.stdout.write(`content check: observed · ${observed.length} source file(s) of ${packageDir} came back in a tool result (${observed.slice(0, MAX_REPORTED).join(", ")})\n`);
process.exit(0);
