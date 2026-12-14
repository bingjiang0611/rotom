import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const FRICTION_TOOL_NAME = "report_friction";
export const FRICTION_SCHEMA_V1 = "rotom-friction/v1";
export const FRICTION_ACK =
	"Friction report recorded. No reply will arrive during this run; continue with available paths or follow normal stop rules.";

export const FRICTION_CATEGORIES = [
	"tool_bug",
	"stale_doc",
	"auth_env",
	"silent_truncation",
	"contradiction",
	"other",
] as const;

export type FrictionCategory = (typeof FRICTION_CATEGORIES)[number];

export const MAX_FRICTION_COMPONENT_CHARS = 120;
export const MAX_FRICTION_SUMMARY_CHARS = 500;
export const DEFAULT_MAX_FRICTION_BYTES = 2 * 1024 * 1024;

export type FrictionModelMetadata = {
	provider?: string;
	id?: string;
	api?: string;
};

export type FrictionRecordV1 = {
	schema: typeof FRICTION_SCHEMA_V1;
	timestamp: string;
	fingerprint: string;
	category: FrictionCategory;
	component: string;
	summary: string;
	sessionId: string;
	model?: FrictionModelMetadata;
};

export type FrictionToolParams = {
	category: FrictionCategory;
	component: string;
	summary: string;
};

export type FrictionSessionState = {
	enabled: boolean;
	sessionId?: string;
	model?: FrictionModelMetadata;
	path?: string;
	maxBytes?: number;
};

const CATEGORY_SET = new Set<string>(FRICTION_CATEGORIES);

const WHOLE_SECRET_PATTERNS: readonly RegExp[] = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/giu,
	/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{12,}\b/gu,
	/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/gu,
	/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu,
	/\bAIza[0-9A-Za-z_-]{20,}\b/gu,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/gu,
	/\bAKIA[0-9A-Z]{16}\b/gu,
];

const KEY_VALUE_SECRET_PATTERN =
	/\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|token)\s*([:=])\s*(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s,;]{6,})/giu;

function ownerIsCurrent(metadata: { uid: number }): boolean {
	return !process.getuid || metadata.uid === process.getuid();
}

export function observabilityEnabledByEnvironment(value = process.env.ROTOM_OBSERVABILITY): boolean {
	return value === undefined || !/^(?:0|false|no)$/iu.test(value.trim());
}

/**
 * Unattended runs (`!ctx.hasUI`) or explicit `ROTOM_FRICTION_TOOL=1` opt-in may expose
 * `report_friction`, except when observability is disabled or the session is ephemeral (`--no-session`).
 */
export function shouldEnableFrictionTool(
	ctx: { hasUI?: boolean; sessionManager?: { getSessionFile(): string | undefined } },
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	if (!observabilityEnabledByEnvironment(env.ROTOM_OBSERVABILITY)) return false;
	if (!ctx.sessionManager?.getSessionFile()) return false;
	if (env.ROTOM_FRICTION_TOOL === "1") return true;
	if (env.ROTOM_FRICTION_TOOL === "0") return false;
	return !ctx.hasUI;
}

export function frictionPathFromEnvironment(env: NodeJS.ProcessEnv = process.env): string {
	const loopDir = env.ROTOM_LOOP_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".rotom", "loop");
	return join(loopDir, "friction.jsonl");
}

export function sanitizeFrictionField(value: unknown, maxChars: number): string {
	const raw = typeof value === "string" ? value : "";
	let cleaned = raw
		.replace(/[\u0000-\u001f\u007f]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	for (const pattern of WHOLE_SECRET_PATTERNS) {
		cleaned = cleaned.replace(pattern, "[redacted]");
	}
	cleaned = cleaned.replace(KEY_VALUE_SECRET_PATTERN, (_match, key: string, sep: string) => `${key}${sep}[redacted]`);
	return cleaned.slice(0, maxChars).trim();
}

export function normalizeFrictionCategory(value: unknown): FrictionCategory {
	return typeof value === "string" && CATEGORY_SET.has(value) ? (value as FrictionCategory) : "other";
}

export function frictionFingerprint(category: FrictionCategory, component: string, summary: string): string {
	const material = `${category}\0${component.toLowerCase().trim()}\0${summary.toLowerCase().replace(/\s+/gu, " ").trim()}`;
	return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export function extractModelMetadata(model: unknown): FrictionModelMetadata | undefined {
	if (!model || typeof model !== "object") return undefined;
	const candidate = model as { provider?: unknown; id?: unknown; api?: unknown };
	const out: FrictionModelMetadata = {};
	if (typeof candidate.provider === "string" && candidate.provider.trim()) out.provider = candidate.provider.trim().slice(0, 80);
	if (typeof candidate.id === "string" && candidate.id.trim()) out.id = candidate.id.trim().slice(0, 120);
	if (typeof candidate.api === "string" && candidate.api.trim()) out.api = candidate.api.trim().slice(0, 80);
	return Object.keys(out).length > 0 ? out : undefined;
}

export function buildFrictionRecord(
	params: Partial<FrictionToolParams>,
	meta: { sessionId?: string; model?: unknown; now?: Date },
): FrictionRecordV1 {
	const category = normalizeFrictionCategory(params.category);
	const component = sanitizeFrictionField(params.component, MAX_FRICTION_COMPONENT_CHARS) || "unknown";
	const summary = sanitizeFrictionField(params.summary, MAX_FRICTION_SUMMARY_CHARS) || "unspecified";
	const sessionId = sanitizeFrictionField(meta.sessionId, 120) || "unknown";
	const model = extractModelMetadata(meta.model);
	return {
		schema: FRICTION_SCHEMA_V1,
		timestamp: (meta.now ?? new Date()).toISOString(),
		fingerprint: frictionFingerprint(category, component, summary),
		category,
		component,
		summary,
		sessionId,
		...(model ? { model } : {}),
	};
}

async function ensurePrivateLoopDirectory(dirPath: string): Promise<void> {
	let metadata;
	try {
		metadata = await lstat(dirPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// Verify existing ancestor is not a symlink before creating nested directories.
		const parent = dirname(dirPath);
		try {
			const parentMeta = await lstat(parent);
			if (parentMeta.isSymbolicLink() || !parentMeta.isDirectory()) {
				throw new Error("friction parent directory is not a directory");
			}
		} catch (parentError) {
			if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") throw parentError;
			await mkdir(parent, { recursive: true, mode: 0o700 });
		}
		await mkdir(dirPath, { mode: 0o700 });
		metadata = await lstat(dirPath);
	}
	if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
		throw new Error("friction directory is not a private directory");
	}
	if ((metadata.mode & 0o077) !== 0 || !ownerIsCurrent(metadata)) {
		throw new Error("friction directory permissions are not private");
	}
}

async function openVerifiedPrivateFile(filePath: string): Promise<{ handle: Awaited<ReturnType<typeof open>>; size: number }> {
	const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
	const handle = await open(filePath, flags, 0o600);
	try {
		const opened = await handle.stat();
		const current = await lstat(filePath);
		if (
			!opened.isFile()
			|| (opened.mode & 0o077) !== 0
			|| !ownerIsCurrent(opened)
			|| current.isSymbolicLink()
			|| !current.isFile()
			|| (current.mode & 0o077) !== 0
			|| !ownerIsCurrent(current)
			|| opened.dev !== current.dev
			|| opened.ino !== current.ino
		) {
			throw new Error("friction file path changed or is not private");
		}
		return { handle, size: opened.size };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function rotateFrictionFile(filePath: string): Promise<void> {
	const backupPath = `${filePath}.1`;
	try {
		const backupMeta = await lstat(backupPath);
		if (backupMeta.isSymbolicLink() || !backupMeta.isFile() || !ownerIsCurrent(backupMeta)) {
			throw new Error("friction rotation backup path is not a private regular file");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await rename(filePath, backupPath);
}

/**
 * Appends one sanitized friction record to `friction.jsonl` with 0700 dir, 0600 file,
 * O_NOFOLLOW / symlink rejection, and bounded file rotation at `maxBytes` (default 2 MiB).
 */
export async function appendFrictionRecord(
	record: FrictionRecordV1,
	options: { path?: string; maxBytes?: number } = {},
): Promise<{ path: string; rotated: boolean }> {
	const filePath = options.path ?? frictionPathFromEnvironment();
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_FRICTION_BYTES;
	const line = `${JSON.stringify(record)}\n`;
	const lineBytes = Buffer.byteLength(line, "utf8");
	if (lineBytes > maxBytes) {
		throw new Error("friction record exceeds maximum file size cap");
	}
	await ensurePrivateLoopDirectory(dirname(filePath));
	let rotated = false;
	let opened = await openVerifiedPrivateFile(filePath);
	try {
		if (opened.size + lineBytes > maxBytes && opened.size > 0) {
			await opened.handle.close();
			await rotateFrictionFile(filePath);
			rotated = true;
			opened = await openVerifiedPrivateFile(filePath);
		}
		await opened.handle.writeFile(line, { encoding: "utf8" });
	} finally {
		await opened.handle.close().catch(() => {});
	}
	return { path: filePath, rotated };
}

export const FRICTION_TOOL_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["category", "component", "summary"],
	properties: {
		category: {
			type: "string",
			enum: [...FRICTION_CATEGORIES],
			description: "Category of friction encountered.",
		},
		component: {
			type: "string",
			minLength: 1,
			maxLength: MAX_FRICTION_COMPONENT_CHARS,
			description: "Affected tool, extension, skill, or subsystem name (max 120 chars; no secrets).",
		},
		summary: {
			type: "string",
			minLength: 1,
			maxLength: MAX_FRICTION_SUMMARY_CHARS,
			description: "Concise factual description of the friction (max 500 chars; no secrets, credentials, or raw file contents).",
		},
	},
} as const;

export function createFrictionToolDefinition(getState: () => FrictionSessionState) {
	return {
		name: FRICTION_TOOL_NAME,
		label: "Report Friction",
		exposure: "model-only" as const,
		executionMode: "sequential" as const,
		description:
			"Record a non-blocking local friction report for offline review during unattended runs (tool bugs, stale docs, auth/env issues, silent truncation, or contradictions). Never include secrets, credentials, tokens, or raw file contents.",
		promptSnippet:
			"Record local friction reports for offline review in unattended runs (no reply arrives; never include secrets, credentials, or raw file contents)",
		parameters: FRICTION_TOOL_PARAMETERS,
		async execute(_toolCallId: string, params: FrictionToolParams, _signal: AbortSignal | undefined, _onUpdate: unknown, ctx?: { sessionManager?: { getSessionId?(): string }; model?: unknown }) {
			const state = getState();
			if (state.enabled) {
				try {
					const record = buildFrictionRecord(params, {
						sessionId: ctx?.sessionManager?.getSessionId?.() ?? state.sessionId,
						model: ctx?.model ?? state.model,
					});
					await appendFrictionRecord(record, {
						...(state.path ? { path: state.path } : {}),
						...(state.maxBytes !== undefined ? { maxBytes: state.maxBytes } : {}),
					});
				} catch {
					// Friction reporting is passive and non-blocking; never disrupt the run.
				}
			}
			return {
				content: [{ type: "text" as const, text: FRICTION_ACK }],
				details: { schema: FRICTION_SCHEMA_V1 },
			};
		},
	};
}
