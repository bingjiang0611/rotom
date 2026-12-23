/**
 * Session-scoped bounded cache for bulky Computer Use payloads.
 *
 * Persisted `toolResult.details` used to inline the full serialized outline (and
 * any base64 image), which made a single long CU session dominate the session
 * JSONL. The in-memory operation state keeps the real object for diffing,
 * `search_ui`, `expand_ui` and `inspect_ui`; persisted details only carry a
 * compact pointer with a digest and structural summary.
 *
 * Outlines are also written to a private, session-scoped disk store (`0700`
 * directories, `0600` files, no symlinks, bounded LRU) so same-process reloads
 * and cross-process session resume can resolve `outlineArtifact.ref` without
 * rereading the session JSONL. The disk store is intentionally not cleared on
 * `session_shutdown`.
 */
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { countOutlineNodes, outlineHasSecureField, type SerializedOutline } from "./outline.ts";

export const ARTIFACT_ROOT_ENV = "ROTOM_CU_ARTIFACT_DIR";

export interface OutlineArtifactRef {
	kind: "outline";
	/** Content-addressed pointer persisted in `details`. */
	ref: string;
	/** Full SHA-256 of the serialized outline. */
	digest: string;
	lookId: string;
	nodeCount: number;
	byteLength: number;
	/** Whether the outline contained a native secure-text-field marker. */
	secure: boolean;
}

export interface ImageArtifactRef {
	kind: "image";
	ref: string;
	digest: string;
	mimeType: string;
	byteLength: number;
	width?: number;
	height?: number;
}

interface CacheEntry<T> {
	value: T;
	bytes: number;
}

const MAX_OUTLINE_ARTIFACTS = 64;
const MAX_OUTLINE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_ARTIFACTS = 16;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

class BoundedCache<T> {
	private readonly entries = new Map<string, CacheEntry<T>>();
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private totalBytes = 0;

	constructor(maxEntries: number, maxBytes: number) {
		this.maxEntries = maxEntries;
		this.maxBytes = maxBytes;
	}

	get(key: string): T | undefined {
		return this.entries.get(key)?.value;
	}

	set(key: string, value: T, bytes: number): void {
		if (bytes > this.maxBytes) return;
		const existing = this.entries.get(key);
		if (existing) {
			this.totalBytes -= existing.bytes;
			this.entries.delete(key);
		}
		this.entries.set(key, { value, bytes });
		this.totalBytes += bytes;
		while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
			const oldest = this.entries.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			const removed = this.entries.get(oldest)!;
			this.entries.delete(oldest);
			this.totalBytes -= removed.bytes;
		}
	}

	clear(): void {
		this.entries.clear();
		this.totalBytes = 0;
	}

	get size(): number {
		return this.entries.size;
	}

	get bytes(): number {
		return this.totalBytes;
	}
}

const outlines = new BoundedCache<SerializedOutline>(MAX_OUTLINE_ARTIFACTS, MAX_OUTLINE_BYTES);
const images = new BoundedCache<string>(MAX_IMAGE_ARTIFACTS, MAX_IMAGE_BYTES);
let sessionSegment = "default";
let tempCounter = 0;

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Switch the disk store to a session-scoped directory. Never deletes old disk files. */
export function setArtifactSession(sessionId?: string): void {
	const trimmed = sessionId?.trim();
	const next = trimmed ? sha256(trimmed).slice(0, 32) : "default";
	if (next !== sessionSegment) {
		sessionSegment = next;
		outlines.clear();
	}
}

function artifactRoot(): string {
	const override = process.env[ARTIFACT_ROOT_ENV]?.trim();
	return override || path.join(tmpdir(), "rotom-cu-artifacts-v1");
}

function artifactDir(): string {
	return path.join(artifactRoot(), sessionSegment);
}

function isSymlink(target: string): boolean {
	try {
		return lstatSync(target).isSymbolicLink();
	} catch {
		return false;
	}
}

function assertNoSymlinkBelow(root: string, target: string): void {
	if (isSymlink(root)) throw new Error(`Refusing to use artifact store through symlink: ${root}`);
	const relative = path.relative(root, target);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new Error(`Refusing artifact path outside its root: ${target}`);
	}
	let current = root;
	for (const part of relative.split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		if (isSymlink(current)) throw new Error(`Refusing artifact path through symlink: ${current}`);
	}
}

function ensurePrivateDir(root: string, dir: string): void {
	assertNoSymlinkBelow(root, dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Best effort: a directory owned by another uid must not be silently used.
		throw new Error(`Artifact directory is not writable as private storage: ${dir}`);
	}
}

function isPrivateFile(target: string): boolean {
	try {
		const stat = lstatSync(target);
		return stat.isFile() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

function outlineFilePrefix(ref: string): string | undefined {
	const match = /^cu-outline:([0-9a-f]{16})$/.exec(ref);
	return match ? match[1] : undefined;
}

function readOutlineFromDisk(ref: string): SerializedOutline | undefined {
	const prefix = outlineFilePrefix(ref);
	if (!prefix) return undefined;
	const root = artifactRoot();
	const dir = artifactDir();
	try {
		assertNoSymlinkBelow(root, dir);
		if (isSymlink(dir) || !statSync(dir).isDirectory()) return undefined;
	} catch {
		return undefined;
	}
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.startsWith(`${prefix}`) && name.endsWith(".json"));
	} catch {
		return undefined;
	}
	for (const name of names) {
		const file = path.join(dir, name);
		const digest = name.slice(0, -".json".length);
		if (digest !== prefix && /^[0-9a-f]{64}$/.test(digest)) {
			if (!digest.startsWith(prefix)) continue;
		}
		try {
			assertNoSymlinkBelow(root, file);
			if (!isPrivateFile(file)) continue;
			const raw = readFileSync(file, "utf8");
			if (/^[0-9a-f]{64}$/.test(digest) && sha256(raw) !== digest) continue;
			const parsed = JSON.parse(raw) as SerializedOutline;
			if (!parsed || typeof parsed !== "object" || !parsed.root || typeof parsed.lookId !== "string") continue;
			try {
				utimesSync(file, new Date(), new Date());
			} catch {
				// LRU touch is best effort.
			}
			return parsed;
		} catch {
			// Corrupt or unsafe entry: try the next candidate.
		}
	}
	return undefined;
}

function pruneDiskOutlines(root: string, dir: string): void {
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return;
	}
	const entries: Array<{ file: string; bytes: number; mtimeMs: number }> = [];
	for (const name of names) {
		const file = path.join(dir, name);
		if (isSymlink(file)) continue;
		try {
			const stat = statSync(file);
			if (!stat.isFile()) continue;
			entries.push({ file, bytes: stat.size, mtimeMs: stat.mtimeMs });
		} catch {
			// Ignore files that vanished.
		}
	}
	let totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
	entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
	let count = entries.length;
	for (const entry of entries) {
		if (count <= MAX_OUTLINE_ARTIFACTS && totalBytes <= MAX_OUTLINE_BYTES) break;
		try {
			assertNoSymlinkBelow(root, entry.file);
			unlinkSync(entry.file);
		} catch {
			// Best effort; a file held elsewhere is pruned next time.
		}
		count -= 1;
		totalBytes -= entry.bytes;
	}
}

function writeOutlineToDisk(digest: string, serialized: string, byteLength: number): void {
	if (byteLength > MAX_OUTLINE_BYTES) return;
	const root = artifactRoot();
	const dir = artifactDir();
	try {
		ensurePrivateDir(root, dir);
		const file = path.join(dir, `${digest}.json`);
		assertNoSymlinkBelow(root, file);
		if (isSymlink(file)) return;
		tempCounter += 1;
		const temp = path.join(dir, `.${digest}.${process.pid}.${tempCounter}.tmp`);
		const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
		const fd = openSync(
			temp,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
			0o600,
		);
		try {
			writeSync(fd, serialized);
		} finally {
			closeSync(fd);
		}
		renameSync(temp, file);
		pruneDiskOutlines(root, dir);
	} catch {
		// Disk persistence is a resumability enhancement; memory still works.
	}
}

export function externalizeOutline(outline: SerializedOutline): OutlineArtifactRef {
	const serialized = JSON.stringify(outline);
	const digest = sha256(serialized);
	const ref = `cu-outline:${digest.slice(0, 16)}`;
	const byteLength = Buffer.byteLength(serialized);
	const descriptor: OutlineArtifactRef = {
		kind: "outline",
		ref,
		digest,
		lookId: outline.lookId,
		nodeCount: countSerializedNodes(outline),
		byteLength,
		secure: outlineHasSecureField(outline),
	};
	outlines.set(ref, outline, byteLength);
	writeOutlineToDisk(digest, serialized, byteLength);
	return descriptor;
}

export function resolveOutlineArtifact(ref: string): SerializedOutline | undefined {
	const cached = outlines.get(ref);
	if (cached) return cached;
	const disk = readOutlineFromDisk(ref);
	if (disk) outlines.set(ref, disk, Buffer.byteLength(JSON.stringify(disk)));
	return disk;
}

export function externalizeImage(base64: string, options: { mimeType?: string; width?: number; height?: number } = {}): ImageArtifactRef {
	const bytes = Buffer.from(base64, "base64");
	const digest = sha256(bytes);
	const ref = `cu-image:${digest.slice(0, 16)}`;
	images.set(ref, base64, bytes.byteLength);
	return {
		kind: "image",
		ref,
		digest,
		mimeType: options.mimeType ?? "image/jpeg",
		byteLength: bytes.byteLength,
		...(options.width !== undefined ? { width: options.width } : {}),
		...(options.height !== undefined ? { height: options.height } : {}),
	};
}

export function resolveImageArtifact(ref: string): string | undefined {
	return images.get(ref);
}

/** Test/diagnostic view of the cache bounds; never persisted. */
export function artifactCacheStats(): { outlines: number; outlineBytes: number; images: number; imageBytes: number } {
	return { outlines: outlines.size, outlineBytes: outlines.bytes, images: images.size, imageBytes: images.bytes };
}

/** Drop in-memory copies only. Disk artifacts survive session shutdown for resume. */
export function clearArtifactCache(): void {
	outlines.clear();
	images.clear();
}

/** Remove this session's disk artifacts (tests/maintenance only). */
export function clearDiskArtifactCache(): void {
	const root = artifactRoot();
	const dir = artifactDir();
	try {
		assertNoSymlinkBelow(root, dir);
		for (const name of readdirSync(dir)) {
			const file = path.join(dir, name);
			if (isSymlink(file)) continue;
			try {
				unlinkSync(file);
			} catch {
				// best effort
			}
		}
	} catch {
		// nothing to clear
	}
}

function countSerializedNodes(outline: SerializedOutline): number {
	const count = (node: SerializedOutline["root"]): number => 1 + node.children.reduce((sum, child) => sum + count(child), 0);
	return count(outline.root);
}

// Re-exported so callers can validate that an in-memory restore and the original
// serialized outline describe the same tree size without re-walking twice.
export { countOutlineNodes };
