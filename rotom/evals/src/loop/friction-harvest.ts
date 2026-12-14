/**
 * Unattended friction report ingestion: reads optional `friction.jsonl` written by
 * `rotom/extensions/observability/friction.ts`, deduplicates by fingerprint, and renders
 * summary statistics for `loop harvest` and `loop unhobble`.
 *
 * Kept strictly outside the north-star detector pipeline so session/week counts and
 * `NORTH_STAR_BEHAVIOR_FINGERPRINT` remain untouched.
 */
import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";

export const FRICTION_CATEGORIES = [
	"tool_bug",
	"stale_doc",
	"auth_env",
	"silent_truncation",
	"contradiction",
	"other",
] as const;

export type FrictionCategory = (typeof FRICTION_CATEGORIES)[number];

const CATEGORY_SET = new Set<string>(FRICTION_CATEGORIES);
const DEFAULT_MAX_READ_BYTES = 8 * 1024 * 1024;

export type FrictionRecord = {
	schema?: string;
	timestamp: string;
	fingerprint: string;
	category: FrictionCategory;
	component: string;
	summary: string;
	sessionId: string;
	model?: string;
};

export type FrictionCluster = {
	fingerprint: string;
	category: FrictionCategory;
	component: string;
	summary: string;
	count: number;
	sessions: number;
	firstSeen: string;
	lastSeen: string;
	models: string[];
};

export type FrictionSummary = {
	total: number;
	unique: number;
	skippedLines: number;
	outsideWindow: number;
	lastSeen: string | null;
	byCategory: Record<string, number>;
	clusters: FrictionCluster[];
};

export function emptyFrictionSummary(): FrictionSummary {
	return {
		total: 0,
		unique: 0,
		skippedLines: 0,
		outsideWindow: 0,
		lastSeen: null,
		byCategory: {},
		clusters: [],
	};
}

function fallbackFingerprint(category: FrictionCategory, component: string, summary: string): string {
	const material = `${category}\0${component.toLowerCase().trim()}\0${summary.toLowerCase().replace(/\s+/gu, " ").trim()}`;
	return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function modelLabel(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (!value || typeof value !== "object") return undefined;
	const raw = value as { provider?: unknown; id?: unknown };
	const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : undefined;
	const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
	if (provider && id) return `${provider}/${id}`;
	return id ?? provider;
}

function parseFrictionLine(line: string): FrictionRecord | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.component !== "string" || !obj.component.trim()) return undefined;
	if (typeof obj.summary !== "string" || !obj.summary.trim()) return undefined;
	const category: FrictionCategory =
		typeof obj.category === "string" && CATEGORY_SET.has(obj.category)
			? (obj.category as FrictionCategory)
			: "other";
	const component = obj.component.trim().slice(0, 120);
	const summary = obj.summary.trim().slice(0, 500);
	const timestamp = typeof obj.timestamp === "string" && !Number.isNaN(Date.parse(obj.timestamp))
		? obj.timestamp
		: "";
	const fingerprint =
		typeof obj.fingerprint === "string" && /^[0-9a-f]{8,64}$/iu.test(obj.fingerprint.trim())
			? obj.fingerprint.trim().toLowerCase()
			: fallbackFingerprint(category, component, summary);
	const sessionId = typeof obj.sessionId === "string" && obj.sessionId.trim() ? obj.sessionId.trim() : "unknown";
	const model = modelLabel(obj.model);
	return {
		...(typeof obj.schema === "string" ? { schema: obj.schema } : {}),
		timestamp,
		fingerprint,
		category,
		component,
		summary,
		sessionId,
		...(model ? { model } : {}),
	};
}

export function summarizeFrictionLines(lines: readonly string[], options: { since?: Date } = {}): FrictionSummary {
	const sinceMs = options.since?.getTime();
	const byCategory: Record<string, number> = {};
	const map = new Map<string, {
		fingerprint: string;
		category: FrictionCategory;
		component: string;
		summary: string;
		count: number;
		sessions: Set<string>;
		firstSeen: string;
		lastSeen: string;
		models: Set<string>;
	}>();
	let total = 0;
	let skippedLines = 0;
	let outsideWindow = 0;
	let latest: string | null = null;

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const record = parseFrictionLine(trimmed);
		if (!record) {
			skippedLines++;
			continue;
		}
		if (sinceMs !== undefined && record.timestamp) {
			const ts = Date.parse(record.timestamp);
			if (!Number.isNaN(ts) && ts < sinceMs) {
				outsideWindow++;
				continue;
			}
		}
		total++;
		byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
		if (record.timestamp && (!latest || record.timestamp > latest)) latest = record.timestamp;

		const existing = map.get(record.fingerprint);
		if (existing) {
			existing.count++;
			if (record.sessionId !== "unknown") existing.sessions.add(record.sessionId);
			if (record.model) existing.models.add(record.model);
			if (record.timestamp) {
				if (!existing.firstSeen || record.timestamp < existing.firstSeen) existing.firstSeen = record.timestamp;
				if (!existing.lastSeen || record.timestamp > existing.lastSeen) existing.lastSeen = record.timestamp;
			}
		} else {
			const sessions = new Set<string>();
			if (record.sessionId !== "unknown") sessions.add(record.sessionId);
			const models = new Set<string>();
			if (record.model) models.add(record.model);
			map.set(record.fingerprint, {
				fingerprint: record.fingerprint,
				category: record.category,
				component: record.component,
				summary: record.summary,
				count: 1,
				sessions,
				firstSeen: record.timestamp,
				lastSeen: record.timestamp,
				models,
			});
		}
	}

	const clusters: FrictionCluster[] = [...map.values()]
		.map((entry) => ({
			fingerprint: entry.fingerprint,
			category: entry.category,
			component: entry.component,
			summary: entry.summary,
			count: entry.count,
			sessions: entry.sessions.size,
			firstSeen: entry.firstSeen,
			lastSeen: entry.lastSeen,
			models: [...entry.models].sort(),
		}))
		.sort((left, right) =>
			right.count - left.count
			|| right.lastSeen.localeCompare(left.lastSeen)
			|| left.fingerprint.localeCompare(right.fingerprint),
		);

	return {
		total,
		unique: clusters.length,
		skippedLines,
		outsideWindow,
		lastSeen: latest,
		byCategory,
		clusters,
	};
}

export async function readFrictionSummary(
	filePath: string,
	options: { since?: Date; maxBytes?: number } = {},
): Promise<{ present: boolean; summary: FrictionSummary }> {
	let info;
	try {
		info = await lstat(filePath);
	} catch {
		return { present: false, summary: emptyFrictionSummary() };
	}
	if (info.isSymbolicLink() || !info.isFile()) {
		return { present: false, summary: emptyFrictionSummary() };
	}
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_READ_BYTES;
	const handle = await open(filePath, "r");
	try {
		const size = Math.min(info.size, maxBytes);
		const buffer = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		const text = buffer.subarray(0, offset).toString("utf8");
		return { present: true, summary: summarizeFrictionLines(text.split("\n"), { since: options.since }) };
	} finally {
		await handle.close().catch(() => {});
	}
}

function escapeCell(value: string): string {
	return value.replace(/[\r\n]+/gu, " ").replace(/\|/gu, "\\|").trim();
}

export function renderFrictionSection(summary: FrictionSummary | undefined, limit = 20): string[] {
	if (!summary || summary.total === 0) return [];
	const categories = Object.entries(summary.byCategory)
		.sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
		.map(([category, count]) => `${category}: ${count}`)
		.join(", ");
	const rows = summary.clusters.slice(0, limit).map((cluster) =>
		`| ${cluster.count} | ${cluster.sessions} | ${cluster.category} | \`${escapeCell(cluster.component)}\` | ${escapeCell(cluster.summary)} | ${cluster.lastSeen ? cluster.lastSeen.slice(0, 16) : "unknown"} |`,
	);
	return [
		"## Friction reports (unattended)",
		"",
		`${summary.total} report(s) deduplicated to ${summary.unique} unique fingerprint(s) (${categories}). Kept separate from the north-star intervention rate.`,
		"",
		"| Count | Sessions | Category | Component | Summary | Last seen |",
		"| ---: | ---: | --- | --- | --- | --- |",
		...rows,
		"",
	];
}
