/**
 * Static + ledger unhobble audit scanner (`npm --prefix rotom/evals run loop -- unhobble`).
 *
 * Zero model calls, strictly read-only. Flags five actionable harness-debt categories:
 *   1. Shipped ledger entries whose evidence is `unmeasured` or `inconclusive`.
 *   2. Hardcoded small token/context caps (`maxTokens <= 4096`, `outputTokens <= 4096`, `contextWindow <= 32768`).
 *   3. Prompt anti-pattern signals in `rotom/extensions/` and `rotom/skills/`.
 *   4. Deferred-tools drift between `DEFERRED_CAPABILITY_GROUPS` and `search_tools`.
 *   5. Stale / low-usage friction report summary if `friction.jsonl` exists.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type FrictionCluster, readFrictionSummary } from "./friction-harvest.ts";
import { type LedgerEntry, parseLedgerDir } from "./ledger.ts";
export { renderUnhobbleMarkdown } from "./unhobble-report.ts";

export const UNHOBBLE_SCHEMA = "rotom-loop-unhobble/v1";

export const SMALL_CAP_THRESHOLDS = {
	maxTokens: 4096,
	outputTokens: 4096,
	contextWindow: 32768,
} as const;

export type SmallCapField = keyof typeof SMALL_CAP_THRESHOLDS;

export type UnmeasuredShippedFinding = {
	id: string;
	date: string;
	change: LedgerEntry["change"];
	evidence: "unmeasured" | "inconclusive";
	decision: "shipped";
	title: string;
	source: string;
	hasAcceptance: boolean;
	priority: "high" | "normal";
};

export type SmallTokenCapFinding = {
	file: string;
	line: number;
	field: SmallCapField;
	value: number;
	threshold: number;
	snippet: string;
};

export type AllCapsBoosterFinding = {
	file: string;
	line: number;
	matches: string[];
	snippet: string;
};

export type FixedCadenceFinding = {
	file: string;
	line: number;
	match: string;
	snippet: string;
};

export type ProhibitionDensityFinding = {
	file: string;
	prohibitions: number;
	nonEmptyLines: number;
	per100Lines: number;
};

export type PromptAntiPatternReport = {
	allCapsBoosters: AllCapsBoosterFinding[];
	fixedCadence: FixedCadenceFinding[];
	highProhibitionDensity: ProhibitionDensityFinding[];
};

export type DeferredCapabilityGroupSummary = {
	id: string;
	label: string;
	toolNames: string[];
};

export type DeferredToolsDriftReport = {
	file: string;
	present: boolean;
	dynamicFromGroups: boolean;
	declaredGroups: DeferredCapabilityGroupSummary[];
	missingFromSearchTools: DeferredCapabilityGroupSummary[];
	status: "ok" | "drift" | "missing-file";
};

export type FrictionAuditSummary = {
	present: boolean;
	total: number;
	unique: number;
	skippedLines: number;
	byCategory: Record<string, number>;
	lastSeen: string | null;
	daysSinceLastReport: number | null;
	stale: boolean;
	lowUsage: boolean;
	topClusters: FrictionCluster[];
};

export type UnhobbleReport = {
	schema: typeof UNHOBBLE_SCHEMA;
	generatedAt: string;
	unmeasuredShipped: UnmeasuredShippedFinding[];
	smallTokenCaps: SmallTokenCapFinding[];
	promptAntiPatterns: PromptAntiPatternReport;
	deferredToolsDrift: DeferredToolsDriftReport;
	friction: FrictionAuditSummary;
	totals: {
		unmeasuredShipped: number;
		smallTokenCaps: number;
		allCapsBoosters: number;
		fixedCadence: number;
		highProhibitionDensity: number;
		deferredToolsMissing: number;
		frictionReports: number;
	};
};

export type UnhobbleOptions = {
	repoRoot: string;
	ledgerDir?: string;
	frictionPath?: string;
	now?: Date;
};

const SKIP_DIRS_CAPS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"vendor",
	"evals",
	"test",
	"tests",
	"fixtures",
	"examples",
	"docs",
	"history",
	"chrome-extension",
]);

const SKIP_DIRS_PROMPTS = new Set([
	".git",
	"node_modules",
	"dist",
	"build",
	"vendor",
	"fixtures",
	"history",
	"chrome-extension",
]);

const CODE_FILE = /\.(?:[cm]?[jt]s)$/u;
const PROMPT_FILE = /\.(?:[cm]?[jt]s|md)$/u;
const TEST_OR_DECL_FILE = /(?:\.(?:test|spec|eval)\.[^.]+$|\.d\.[cm]?ts$)/u;

const CHANGE_PRIORITY: Record<LedgerEntry["change"], number> = {
	prompt: 0,
	mechanism: 1,
	removal: 2,
	eval: 3,
};

function posixRel(root: string, filePath: string): string {
	return relative(root, filePath).replaceAll("\\", "/");
}

function walkFiles(root: string, skipDirs: ReadonlySet<string>, includeFile: (name: string) => boolean): string[] {
	const results: string[] = [];
	const visit = (dir: string) => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (skipDirs.has(entry.name)) continue;
				visit(full);
			} else if (entry.isFile() && includeFile(entry.name)) {
				results.push(full);
			}
		}
	};
	try {
		const info = lstatSync(root);
		if (!info.isDirectory() || info.isSymbolicLink()) return [];
	} catch {
		return [];
	}
	visit(root);
	return results.sort();
}

export function findUnmeasuredShipped(entries: readonly LedgerEntry[]): UnmeasuredShippedFinding[] {
	return entries
		.filter(
			(entry): entry is LedgerEntry & { decision: "shipped"; evidence: "unmeasured" | "inconclusive" } =>
				entry.decision === "shipped" && (entry.evidence === "unmeasured" || entry.evidence === "inconclusive"),
		)
		.map((entry) => ({
			id: entry.id,
			date: entry.date,
			change: entry.change,
			evidence: entry.evidence,
			decision: entry.decision,
			title: entry.title,
			source: entry.source,
			hasAcceptance: entry.acceptance !== undefined,
			priority: (entry.change === "prompt" || entry.change === "mechanism" ? "high" : "normal") as "high" | "normal",
		}))
		.sort((left, right) =>
			CHANGE_PRIORITY[left.change] - CHANGE_PRIORITY[right.change]
			|| right.date.localeCompare(left.date)
			|| left.id.localeCompare(right.id),
		);
}

const CAP_PATTERN = /\b(maxTokens|outputTokens|contextWindow)\s*[:=]\s*([0-9][0-9_]*)\b/gu;

function stripLineComment(line: string): string {
	// Keep URLs like https:// intact while stripping simple trailing `// ...` comments.
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		const prev = i > 0 ? line[i - 1] : "";
		if (ch === "'" && !inDouble && !inTemplate && prev !== "\\") inSingle = !inSingle;
		else if (ch === '"' && !inSingle && !inTemplate && prev !== "\\") inDouble = !inDouble;
		else if (ch === "`" && !inSingle && !inDouble && prev !== "\\") inTemplate = !inTemplate;
		else if (!inSingle && !inDouble && !inTemplate && ch === "/" && line[i + 1] === "/") {
			return line.slice(0, i);
		}
	}
	return line;
}

export function scanSmallTokenCaps(repoRoot: string): SmallTokenCapFinding[] {
	const findings: SmallTokenCapFinding[] = [];
	const roots = [join(repoRoot, "rotom"), join(repoRoot, "packages")];
	const files = roots.flatMap((dir) =>
		walkFiles(dir, SKIP_DIRS_CAPS, (name) => CODE_FILE.test(name) && !TEST_OR_DECL_FILE.test(name)),
	);
	for (const file of files) {
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const rel = posixRel(repoRoot, file);
		const lines = content.split("\n");
		for (let i = 0; i < lines.length; i++) {
			const rawLine = lines[i] ?? "";
			const trimmed = rawLine.trim();
			if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
			const code = stripLineComment(rawLine);
			CAP_PATTERN.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = CAP_PATTERN.exec(code)) !== null) {
				const field = match[1] as SmallCapField;
				const value = Number(match[2]!.replaceAll("_", ""));
				const threshold = SMALL_CAP_THRESHOLDS[field];
				if (Number.isFinite(value) && value > 0 && value <= threshold) {
					findings.push({
						file: rel,
						line: i + 1,
						field,
						value,
						threshold,
						snippet: trimmed.slice(0, 140),
					});
				}
			}
		}
	}
	return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.field.localeCompare(b.field));
}

const ALL_CAPS_BOOSTER_PATTERN = /(?<![A-Za-z0-9_])(MUST|NEVER|ALWAYS|CRITICAL|IMPORTANT)(?![A-Za-z0-9_])/gu;
const FIXED_CADENCE_PATTERN = /\bevery\s+\d+\s+tool\s+calls?\b/giu;
const PROHIBITION_PATTERN = /\b(?:never|do\s+not|don['’]t)\b/giu;
const PROHIBITION_MIN_COUNT = 5;
const PROHIBITION_MIN_PER_100_LINES = 8;

export function scanPromptAntiPatterns(repoRoot: string): PromptAntiPatternReport {
	const allCapsBoosters: AllCapsBoosterFinding[] = [];
	const fixedCadence: FixedCadenceFinding[] = [];
	const highProhibitionDensity: ProhibitionDensityFinding[] = [];

	const roots = [join(repoRoot, "rotom", "extensions"), join(repoRoot, "rotom", "skills")];
	const files = roots.flatMap((dir) =>
		walkFiles(dir, SKIP_DIRS_PROMPTS, (name) => PROMPT_FILE.test(name) && !TEST_OR_DECL_FILE.test(name)),
	);

	for (const file of files) {
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const rel = posixRel(repoRoot, file);
		const isMarkdown = rel.endsWith(".md");
		const lines = content.split("\n");
		let prohibitions = 0;
		let nonEmptyLines = 0;

		for (let i = 0; i < lines.length; i++) {
			const rawLine = lines[i] ?? "";
			const trimmed = rawLine.trim();
			if (!trimmed) continue;
			if (!isMarkdown && (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*"))) continue;
			nonEmptyLines++;
			const target = isMarkdown ? rawLine : stripLineComment(rawLine);

			const boosters = [...target.matchAll(ALL_CAPS_BOOSTER_PATTERN)].map((m) => m[1]!);
			if (boosters.length > 0) {
				allCapsBoosters.push({
					file: rel,
					line: i + 1,
					matches: [...new Set(boosters)],
					snippet: trimmed.slice(0, 140),
				});
			}

			for (const cadenceMatch of target.matchAll(FIXED_CADENCE_PATTERN)) {
				fixedCadence.push({
					file: rel,
					line: i + 1,
					match: cadenceMatch[0],
					snippet: trimmed.slice(0, 140),
				});
			}

			const lineProhibitions = target.match(PROHIBITION_PATTERN);
			if (lineProhibitions) prohibitions += lineProhibitions.length;
		}

		if (nonEmptyLines > 0 && prohibitions >= PROHIBITION_MIN_COUNT) {
			const per100Lines = Math.round((prohibitions / nonEmptyLines) * 1000) / 10;
			if (per100Lines >= PROHIBITION_MIN_PER_100_LINES) {
				highProhibitionDensity.push({
					file: rel,
					prohibitions,
					nonEmptyLines,
					per100Lines,
				});
			}
		}
	}

	return {
		allCapsBoosters: allCapsBoosters.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
		fixedCadence: fixedCadence.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
		highProhibitionDensity: highProhibitionDensity.sort(
			(a, b) => b.per100Lines - a.per100Lines || b.prohibitions - a.prohibitions || a.file.localeCompare(b.file),
		),
	};
}

function extractBalanced(source: string, openIndex: number, openChar: "[" | "{", closeChar: "]" | "}"): string | undefined {
	if (source[openIndex] !== openChar) return undefined;
	let depth = 0;
	let inSingle = false;
	let inDouble = false;
	let inTemplate = false;
	let inLineComment = false;
	let inBlockComment = false;
	for (let i = openIndex; i < source.length; i++) {
		const ch = source[i]!;
		const next = source[i + 1] ?? "";
		const prev = i > 0 ? source[i - 1]! : "";
		if (inLineComment) {
			if (ch === "\n") inLineComment = false;
			continue;
		}
		if (inBlockComment) {
			if (ch === "*" && next === "/") { inBlockComment = false; i++; }
			continue;
		}
		if (!inSingle && !inDouble && !inTemplate) {
			if (ch === "/" && next === "/") { inLineComment = true; i++; continue; }
			if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
		}
		if (ch === "'" && !inDouble && !inTemplate && prev !== "\\") { inSingle = !inSingle; continue; }
		if (ch === '"' && !inSingle && !inTemplate && prev !== "\\") { inDouble = !inDouble; continue; }
		if (ch === "`" && !inSingle && !inDouble && prev !== "\\") { inTemplate = !inTemplate; continue; }
		if (inSingle || inDouble || inTemplate) continue;
		if (ch === openChar) depth++;
		else if (ch === closeChar) {
			depth--;
			if (depth === 0) return source.slice(openIndex, i + 1);
		}
	}
	return undefined;
}

function extractStringLiterals(snippet: string): string[] {
	const strings: string[] = [];
	const pattern = /(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`)/gu;
	for (const match of snippet.matchAll(pattern)) {
		const text = match[1] ?? match[2] ?? match[3] ?? "";
		if (text) strings.push(text);
	}
	return strings;
}

function parseDeclaredGroups(source: string): DeferredCapabilityGroupSummary[] {
	const declMatch = /\bDEFERRED_CAPABILITY_GROUPS\s*=\s*\[/u.exec(source);
	if (!declMatch) return [];
	const bracketIndex = declMatch.index + declMatch[0].length - 1;
	const arrayText = extractBalanced(source, bracketIndex, "[", "]");
	if (!arrayText) return [];
	const groups: DeferredCapabilityGroupSummary[] = [];
	let cursor = 1;
	while (cursor < arrayText.length) {
		const braceIndex = arrayText.indexOf("{", cursor);
		if (braceIndex === -1) break;
		const objText = extractBalanced(arrayText, braceIndex, "{", "}");
		if (!objText) break;
		cursor = braceIndex + objText.length;
		const idMatch = /\bid\s*:\s*["']([^"']+)["']/u.exec(objText);
		const labelMatch = /\blabel\s*:\s*["']([^"']+)["']/u.exec(objText);
		const toolsMatch = /\btoolNames\s*:\s*\[/u.exec(objText);
		let toolNames: string[] = [];
		if (toolsMatch) {
			const toolsBracket = toolsMatch.index + toolsMatch[0].length - 1;
			const toolsArray = extractBalanced(objText, toolsBracket, "[", "]");
			if (toolsArray) toolNames = extractStringLiterals(toolsArray);
		}
		if (idMatch && labelMatch) {
			groups.push({ id: idMatch[1]!, label: labelMatch[1]!, toolNames });
		}
	}
	return groups;
}

function extractSearchToolsSurface(source: string): { text: string; dynamicFromGroups: boolean } {
	const parts: string[] = [];
	let dynamicFromGroups = false;

	const guidelinesMatch = /\bDEFERRED_TOOL_ROUTING_GUIDELINES\s*=\s*\[/u.exec(source);
	if (guidelinesMatch) {
		const idx = guidelinesMatch.index + guidelinesMatch[0].length - 1;
		const block = extractBalanced(source, idx, "[", "]");
		if (block) {
			if (/\bDEFERRED_CAPABILITY_GROUPS\b/u.test(block)) dynamicFromGroups = true;
			parts.push(...extractStringLiterals(block));
		}
	}

	const registerMatch = /pi\.registerTool\(\s*\{/u.exec(source);
	if (registerMatch) {
		const braceIdx = registerMatch.index + registerMatch[0].length - 1;
		const toolBlock = extractBalanced(source, braceIdx, "{", "}");
		if (toolBlock) {
			// Stop before `execute(` so runtime fallback messages don't hide prompt-surface drift.
			const executeIdx = toolBlock.search(/\b(?:async\s+)?execute\s*\(/u);
			const header = executeIdx >= 0 ? toolBlock.slice(0, executeIdx) : toolBlock;
			for (const field of ["description", "promptSnippet", "promptGuidelines"] as const) {
				const fieldPattern = new RegExp(`\\b${field}\\s*:([^,\\n}]+(?:\\n[^\\n]*?)?)(?=,\\s*\\n|\\n\\s*\\w+\\s*:|\\n\\s*\\})`, "u");
				const fieldMatch = fieldPattern.exec(header);
				if (fieldMatch) {
					const expr = fieldMatch[1]!;
					if (/\bDEFERRED_CAPABILITY_GROUPS\b/u.test(expr)) dynamicFromGroups = true;
					parts.push(...extractStringLiterals(expr));
				}
			}
			// Also capture multi-line promptGuidelines arrays directly.
			const pgIdx = header.search(/\bpromptGuidelines\s*:\s*\[/u);
			if (pgIdx >= 0) {
				const openIdx = header.indexOf("[", pgIdx);
				const pgBlock = extractBalanced(header, openIdx, "[", "]");
				if (pgBlock) {
					if (/\bDEFERRED_CAPABILITY_GROUPS\b/u.test(pgBlock)) dynamicFromGroups = true;
					parts.push(...extractStringLiterals(pgBlock));
				}
			}
		}
	}

	return { text: parts.join(" \n ").toLowerCase(), dynamicFromGroups };
}

function groupMentionedInSurface(group: DeferredCapabilityGroupSummary, surfaceLower: string): boolean {
	if (surfaceLower.includes(group.label.toLowerCase())) return true;
	if (group.id.includes("_")) {
		const idLower = group.id.toLowerCase();
		if (surfaceLower.includes(idLower) || surfaceLower.includes(idLower.replaceAll("_", " "))) return true;
	}
	for (const toolName of group.toolNames) {
		if (surfaceLower.includes(toolName.toLowerCase())) return true;
	}
	return false;
}

export function auditDeferredToolsDrift(repoRoot: string): DeferredToolsDriftReport {
	const relFile = "rotom/extensions/third-party/deferred-tools/register.ts";
	const absFile = join(repoRoot, relFile);
	let source: string;
	try {
		const info = lstatSync(absFile);
		if (info.isSymbolicLink() || !info.isFile()) {
			return { file: relFile, present: false, dynamicFromGroups: false, declaredGroups: [], missingFromSearchTools: [], status: "missing-file" };
		}
		source = readFileSync(absFile, "utf8");
	} catch {
		return { file: relFile, present: false, dynamicFromGroups: false, declaredGroups: [], missingFromSearchTools: [], status: "missing-file" };
	}

	const declaredGroups = parseDeclaredGroups(source);
	const { text: surfaceLower, dynamicFromGroups } = extractSearchToolsSurface(source);
	const missingFromSearchTools = dynamicFromGroups
		? []
		: declaredGroups.filter((group) => !groupMentionedInSurface(group, surfaceLower));

	return {
		file: relFile,
		present: true,
		dynamicFromGroups,
		declaredGroups,
		missingFromSearchTools,
		status: missingFromSearchTools.length === 0 ? "ok" : "drift",
	};
}

const STALE_FRICTION_DAYS = 14;
const LOW_USAGE_FRICTION_THRESHOLD = 5;

export async function summarizeFrictionForUnhobble(frictionPath: string, now: Date): Promise<FrictionAuditSummary> {
	const { present, summary } = await readFrictionSummary(frictionPath);
	let daysSinceLastReport: number | null = null;
	if (summary.lastSeen) {
		const parsed = Date.parse(summary.lastSeen);
		if (!Number.isNaN(parsed)) {
			daysSinceLastReport = Math.max(0, Math.floor((now.getTime() - parsed) / 86_400_000));
		}
	}
	const stale = present && (summary.total === 0 || (daysSinceLastReport !== null && daysSinceLastReport > STALE_FRICTION_DAYS));
	const lowUsage = present && summary.total > 0 && summary.total < LOW_USAGE_FRICTION_THRESHOLD;
	return {
		present,
		total: summary.total,
		unique: summary.unique,
		skippedLines: summary.skippedLines,
		byCategory: summary.byCategory,
		lastSeen: summary.lastSeen,
		daysSinceLastReport,
		stale,
		lowUsage,
		topClusters: summary.clusters.slice(0, 10),
	};
}

export async function runUnhobbleAudit(options: UnhobbleOptions): Promise<UnhobbleReport> {
	const now = options.now ?? new Date();
	const ledgerDir = options.ledgerDir ?? join(options.repoRoot, "rotom", "evals", "loop", "ledger");
	const entries = parseLedgerDir(ledgerDir, options.repoRoot);
	const unmeasuredShipped = findUnmeasuredShipped(entries);
	const smallTokenCaps = scanSmallTokenCaps(options.repoRoot);
	const promptAntiPatterns = scanPromptAntiPatterns(options.repoRoot);
	const deferredToolsDrift = auditDeferredToolsDrift(options.repoRoot);
	const friction = options.frictionPath
		? await summarizeFrictionForUnhobble(options.frictionPath, now)
		: {
			present: false,
			total: 0,
			unique: 0,
			skippedLines: 0,
			byCategory: {},
			lastSeen: null,
			daysSinceLastReport: null,
			stale: false,
			lowUsage: false,
			topClusters: [],
		};

	return {
		schema: UNHOBBLE_SCHEMA,
		generatedAt: now.toISOString(),
		unmeasuredShipped,
		smallTokenCaps,
		promptAntiPatterns,
		deferredToolsDrift,
		friction,
		totals: {
			unmeasuredShipped: unmeasuredShipped.length,
			smallTokenCaps: smallTokenCaps.length,
			allCapsBoosters: promptAntiPatterns.allCapsBoosters.length,
			fixedCadence: promptAntiPatterns.fixedCadence.length,
			highProhibitionDensity: promptAntiPatterns.highProhibitionDensity.length,
			deferredToolsMissing: deferredToolsDrift.missingFromSearchTools.length,
			frictionReports: friction.total,
		},
	};
}
