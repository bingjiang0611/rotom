import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { CompactionEntry, ProjectedSessionEntry, SessionEntry } from "../session-manager.ts";
import { isEditedCheckpoint } from "./handoff.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	MAX_READ_FILES,
} from "./utils.ts";

const MAX_FILE_DISPLAY = 2048;

const labels = {
	success: "",
	failed: "failed",
	unknown: "unknown",
	"failed-after-success": "failed (earlier write applied)",
	"unknown-after-success": "unknown (earlier write applied)",
	"partial-failed": "partial (applied, follow-up failed)",
	"partial-skipped": "partial (applied, follow-up skipped)",
} as const;
export type FileOutcome = keyof typeof labels;
type FileLists = ReturnType<typeof computeFileLists>;
type Display = { read: number[]; modified: number[]; omitted: number };

/** Indices into the two sorted legacy arrays. Keep order separately to avoid promoting paths by spelling. */
export interface FileEvidence {
	version: 1;
	readOrder: number[];
	writes: [index: number, result: FileOutcome][];
	display?: Display;
}

type Details = FileLists & { fileEvidence?: FileEvidence };

function applied(status: FileOutcome): boolean {
	return status !== "failed" && status !== "unknown";
}

function mutationResult(message: ToolResultMessage): FileOutcome {
	const details = message.details;
	if (details && typeof details === "object" && "actionFusion" in details) {
		const receipt = details.actionFusion;
		if (
			!receipt ||
			typeof receipt !== "object" ||
			!("version" in receipt) ||
			receipt.version !== 1 ||
			!("mutation" in receipt) ||
			receipt.mutation !== "applied" ||
			!("followup" in receipt)
		)
			return "unknown";
		if (message.isError === true && receipt.followup === "failed") return "partial-failed";
		if (message.isError === true && receipt.followup === "skipped") return "partial-skipped";
		if (message.isError === false && receipt.followup === "succeeded") return "success";
		return "unknown";
	}
	return message.isError === true ? "failed" : message.isError === false ? "success" : "unknown";
}

function validIndices(value: unknown, length: number): value is number[] {
	return (
		Array.isArray(value) &&
		value.length <= length &&
		value.every((v) => Number.isSafeInteger(v) && v >= 0 && v < length) &&
		new Set(value).size === value.length
	);
}

function hasPaths(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((path) => typeof path === "string");
}

function validEvidence(value: unknown, { readFiles, modifiedFiles }: FileLists): value is FileEvidence {
	if (!value || typeof value !== "object") return false;
	const { version, readOrder, writes, display } = value as Partial<FileEvidence>;
	if (
		version !== 1 ||
		!validIndices(readOrder, readFiles.length) ||
		readOrder.length !== readFiles.length ||
		!Array.isArray(writes) ||
		writes.length !== modifiedFiles.length ||
		!writes.every(
			(entry) =>
				Array.isArray(entry) &&
				entry.length === 2 &&
				typeof entry[1] === "string" &&
				Object.hasOwn(labels, entry[1]),
		) ||
		!validIndices(
			writes.map(([i]) => i),
			modifiedFiles.length,
		)
	)
		return false;
	return (
		display === undefined ||
		(!!display &&
			validIndices(display.read, readFiles.length) &&
			validIndices(display.modified, modifiedFiles.length) &&
			display.omitted === readFiles.length + modifiedFiles.length - display.read.length - display.modified.length)
	);
}

function addPrevious(fileOps: FileOperations, outcomes: Map<string, FileOutcome>, previous?: CompactionEntry): void {
	if (!previous?.details || previous.fromHook) return;
	const raw = previous.details as Partial<Details>;
	const readFiles = hasPaths(raw.readFiles) ? raw.readFiles : [];
	const modifiedFiles = hasPaths(raw.modifiedFiles) ? raw.modifiedFiles : [];
	const evidence = raw.fileEvidence;
	if (validEvidence(evidence, { readFiles, modifiedFiles })) {
		for (const i of evidence.readOrder.slice(-MAX_READ_FILES)) fileOps.read.add(readFiles[i]);
		for (const [i, outcome] of evidence.writes) outcomes.set(modifiedFiles[i], outcome);
	} else {
		for (const path of readFiles.slice(-MAX_READ_FILES)) fileOps.read.add(path);
		// Earlier versions saved the requested paths, including failed or missing mutations.
		for (const path of modifiedFiles) outcomes.set(path, "unknown");
	}
	for (const path of modifiedFiles) fileOps.edited.add(path);
}

/** A context edit can change a call's path while leaving the receipt and call ID intact. */
export function checkpointFileOps(
	branch: readonly SessionEntry[],
	entries: readonly ProjectedSessionEntry[],
	previous?: CompactionEntry,
): FileOperations {
	const edited = new Set<string>();
	// Edits after the cut can still target an entry in the summarized prefix.
	for (const entry of branch) if (entry.type === "context_edit") edited.add(entry.targetId);

	const messages: AgentMessage[] = [];
	let editedCaller = false;
	for (const { sourceEntry, messages: projected } of entries) {
		if (sourceEntry.type !== "message") continue;
		const changed = edited.has(sourceEntry.id);
		const role = sourceEntry.message.role;
		if (role === "assistant") editedCaller = changed;
		// The retained result of an edited script can still hold nested calls to the old paths.
		if (changed || (role === "toolResult" && editedCaller)) continue;
		messages.push(...projected);
	}
	return collectCompactionFileOps(messages, isEditedCheckpoint(branch, previous) ? undefined : previous);
}

type Attempt = { path: string; name: string; result?: FileOutcome };

export function collectCompactionFileOps(
	messages: readonly AgentMessage[],
	previous?: CompactionEntry,
): FileOperations {
	const fileOps = createFileOps();
	const outcomes = new Map<string, FileOutcome>();
	fileOps.writeOutcomes = outcomes;
	addPrevious(fileOps, outcomes, previous);

	// Calls in one batch may return out of order. Do not match a result to another assistant turn.
	const pending = new Map<string, Attempt>();
	const attempts: Attempt[] = [];
	for (const message of messages) {
		if (message.role === "assistant" || message.role === "user") pending.clear();
		if (message.role === "toolResult") {
			const attempt = pending.get(message.toolCallId);
			if (attempt) {
				attempt.result =
					attempt.result === undefined && message.toolName === attempt.name ? mutationResult(message) : "unknown";
			}
		}
		const ids = message.role === "toolResult" && message.nestedCalls ? new Map<string, Attempt>() : pending;
		extractFileOpsFromMessage(message, fileOps, (path, call) => {
			const attempt: Attempt = { path, name: call.name };
			attempts.push(attempt);
			if (!call.id) return;
			const other = ids.get(call.id);
			if (other) {
				other.result = "unknown";
				return;
			}
			ids.set(call.id, attempt);
			if (message.role === "toolResult" && "status" in call) {
				// Nested receipts have their own status. Failed fused calls lack mutation details.
				if (call.status === "ok") attempt.result = "success";
				else if (call.status === "error" && call.arguments?.then_run === undefined) attempt.result = "failed";
			}
		});
	}

	for (const { path, result = "unknown" } of attempts) recordOutcome(outcomes, path, result);
	return fileOps;
}

function recordOutcome(outcomes: Map<string, FileOutcome>, path: string, result: FileOutcome): void {
	const prior = outcomes.get(path);
	const earlierWrite = prior !== undefined && applied(prior);
	outcomes.delete(path);
	outcomes.set(
		path,
		earlierWrite && result === "failed"
			? "failed-after-success"
			: earlierWrite && result === "unknown"
				? "unknown-after-success"
				: result,
	);
}

/** Read receipts locally, even though branch summary prompts omit raw tool outputs. */
export function branchFileOps(entries: readonly SessionEntry[], start: number): FileOperations {
	const projected = entries
		.slice(start)
		.flatMap((sourceEntry) =>
			sourceEntry.type === "message" ? [{ sourceEntry, messages: [sourceEntry.message] }] : [],
		);
	const files = checkpointFileOps(entries, projected);
	const reads = new Set<string>();
	const outcomes = new Map<string, FileOutcome>();
	for (const entry of entries) {
		if (entry.type !== "branch_summary" || entry.fromHook || !entry.details) continue;
		const prior = entry.details as Partial<FileLists> & { fileEvidenceVersion?: unknown };
		if (hasPaths(prior.readFiles)) {
			for (const path of prior.readFiles.slice(-MAX_READ_FILES)) if (!files.read.has(path)) reads.add(path);
		}
		if (hasPaths(prior.modifiedFiles)) {
			for (const path of prior.modifiedFiles) {
				files.edited.add(path);
				// Legacy branch summaries listed attempts. Only the new confirmed-only contract vouches for a write.
				recordOutcome(outcomes, path, prior.fileEvidenceVersion === 1 ? "success" : "unknown");
			}
		}
	}
	for (const [path, result] of files.writeOutcomes ?? []) recordOutcome(outcomes, path, result);
	return { ...files, read: new Set([...reads, ...files.read]), writeOutcomes: outcomes };
}

export function confirmedBranchFiles(fileOps: FileOperations, candidates: string[]): string[] {
	return candidates.filter((path) => applied(fileOps.writeOutcomes?.get(path) ?? "unknown"));
}

function render(
	files: FileLists,
	status: FileOutcome[],
	display: Display,
): { fileSuffix: string; confirmedFiles: string[] } {
	const confirmedFiles: string[] = [];
	const attempts: string[] = [];
	for (const i of display.modified) {
		const path = files.modifiedFiles[i];
		if (applied(status[i])) confirmedFiles.push(path);
		if (labels[status[i]]) attempts.push(`${labels[status[i]]}: ${path}`);
	}
	if (display.omitted) attempts.push(`[${display.omitted} file paths omitted]`);
	const note = attempts.length ? `\n\n<file-outcomes>\n${attempts.join("\n")}\n</file-outcomes>` : "";
	return {
		fileSuffix:
			note +
			formatFileOperations(
				display.read.map((i) => files.readFiles[i]),
				confirmedFiles,
			),
		confirmedFiles,
	};
}

/** Strip only a byte-exact generated suffix. Never guess for hooks, unsupported versions or damaged metadata. */
export function carriedFileListSuffix(entry: CompactionEntry): string | undefined {
	const raw = entry.details as Partial<Details> | undefined;
	if (entry.fromHook || !hasPaths(raw?.readFiles) || !hasPaths(raw.modifiedFiles)) return undefined;
	const { readFiles, modifiedFiles, fileEvidence } = raw;
	let suffix: string;
	if (fileEvidence === undefined) {
		suffix = formatFileOperations(readFiles, modifiedFiles);
	} else {
		const files = { readFiles, modifiedFiles };
		if (!validEvidence(fileEvidence, files) || !fileEvidence.display) return undefined;
		const statuses: FileOutcome[] = [];
		for (const [i, outcome] of fileEvidence.writes) statuses[i] = outcome;
		suffix = render(files, statuses, fileEvidence.display).fileSuffix;
	}
	return suffix && entry.summary.endsWith(suffix) ? suffix : undefined;
}

function indices(paths: string[], order: Iterable<string>): number[] {
	const byPath = new Map(paths.map((path, i) => [path, i]));
	return Array.from(order).flatMap((path) => {
		const i = byPath.get(path);
		return i === undefined ? [] : [i];
	});
}

function selectDisplay(files: FileLists, status: FileOutcome[], all: Display, budget: number): Display {
	const { readFiles, modifiedFiles } = files;
	const eligible = (path: string) =>
		path.length > 0 && path.length <= budget && !/[<>\r\n\u2028\u2029]/u.test(path) && path.isWellFormed();

	// A partial selection needs a marker that the complete selection does not.
	let chars = 0;
	const mayFit = (path: string) => {
		chars += path.length;
		return chars <= budget && eligible(path);
	};
	if (modifiedFiles.every(mayFit) && readFiles.every(mayFit) && render(files, status, all).fileSuffix.length <= budget)
		return all;

	const display: Display = { read: [], modified: [], omitted: readFiles.length + modifiedFiles.length };
	let remaining = budget;
	for (const kind of ["modified", "read"] as const) {
		const paths = kind === "modified" ? modifiedFiles : readFiles;
		for (const i of all[kind]) {
			const path = paths[i];
			if (path.length > remaining + 1 || !eligible(path)) continue;
			display[kind].push(i);
			display.omitted--;
			const size = render(files, status, display).fileSuffix.length;
			if (size <= budget) remaining = budget - size;
			else {
				display[kind].pop();
				display.omitted++;
			}
		}
	}
	return display;
}

export function buildFileEvidence(fileOps: FileOperations, maxChars = MAX_FILE_DISPLAY) {
	const files = computeFileLists(fileOps);
	const { readFiles, modifiedFiles } = files;
	const { writeOutcomes } = fileOps;
	// A caller can still supply explicit edited/written sets to compact(). History always uses receipts.
	const status = modifiedFiles.map(
		(path): FileOutcome => (writeOutcomes ? (writeOutcomes.get(path) ?? "unknown") : "success"),
	);
	const readOrder = indices(readFiles, fileOps.read);
	const edits = indices(modifiedFiles, writeOutcomes?.keys() ?? modifiedFiles);
	const included = new Set(edits);
	for (const i of modifiedFiles.keys()) if (!included.has(i)) edits.push(i);

	// Most recent confirmed writes first, then other attempts and read-only files.
	const recent = edits.toReversed();
	const all: Display = {
		read: writeOutcomes ? readOrder.toReversed() : [...readFiles.keys()],
		modified: writeOutcomes
			? [...recent.filter((i) => applied(status[i])), ...recent.filter((i) => !applied(status[i]))]
			: edits,
		omitted: 0,
	};
	const budget = Math.max(0, Math.min(maxChars, MAX_FILE_DISPLAY));
	const display = selectDisplay(files, status, all, budget);
	const details: Details = files;
	const output = render(files, status, display);
	const fits = output.fileSuffix.length <= budget;
	if ((writeOutcomes && (readFiles.length || modifiedFiles.length)) || display.omitted) {
		details.fileEvidence = {
			version: 1,
			readOrder,
			writes: edits.map((i) => [i, status[i]]),
			...(fits ? { display } : {}),
		};
	}
	return { details, ...(fits ? output : { fileSuffix: "", confirmedFiles: [] }) };
}
