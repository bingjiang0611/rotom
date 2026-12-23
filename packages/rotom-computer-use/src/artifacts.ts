/**
 * Session-scoped bounded cache for bulky Computer Use payloads.
 *
 * Persisted `toolResult.details` used to inline the full serialized outline (and
 * any base64 image), which made a single long CU session dominate the session
 * JSONL. The in-memory operation state keeps the real object for diffing,
 * `search_ui`, `expand_ui` and `inspect_ui`; persisted details only carry a
 * compact pointer with a digest and structural summary. The cache is bounded by
 * both entry count and byte budget and is cleared when the CU session ends.
 */
import { createHash } from "node:crypto";
import { countOutlineNodes, outlineHasSecureField, type SerializedOutline } from "./outline.ts";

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

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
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
	return descriptor;
}

export function resolveOutlineArtifact(ref: string): SerializedOutline | undefined {
	return outlines.get(ref);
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

export function clearArtifactCache(): void {
	outlines.clear();
	images.clear();
}

function countSerializedNodes(outline: SerializedOutline): number {
	const count = (node: SerializedOutline["root"]): number => 1 + node.children.reduce((sum, child) => sum + count(child), 0);
	return count(outline.root);
}

// Re-exported so callers can validate that an in-memory restore and the original
// serialized outline describe the same tree size without re-walking twice.
export { countOutlineNodes };
