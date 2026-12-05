// Screenshot validation and the encrypted at-rest artifact store.
//
// The model-facing path keeps bytes in memory for one call only; a screenshot that must
// outlive the turn is written as ciphertext under a private directory and removed on close.
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_MODEL_SCREENSHOT_BYTES, record, safeString } from "./browser-relay.ts";

export interface BrowserScreenshotV1 {
	schemaVersion: 1;
	kind: "rotom-browser-screenshot";
	tabName: string;
	tabId: number;
	documentGeneration: number;
	observationEpoch: number;
	viewport: { width: number; height: number; pageX: number; pageY: number; scale: number };
	mimeType: "image/jpeg";
	data: string;
}

export function validateBrowserScreenshotV1(value: unknown, maxBytes = MAX_MODEL_SCREENSHOT_BYTES): BrowserScreenshotV1 {
	if (!record(value) || value.schemaVersion !== 1 || value.kind !== "rotom-browser-screenshot" || value.mimeType !== "image/jpeg" || typeof value.data !== "string") throw new Error("browser screenshot schema 无效");
	const tabName = safeString(value.tabName, "tabName", 128);
	if (!Number.isSafeInteger(value.tabId) || (value.tabId as number) < 0 || !Number.isSafeInteger(value.documentGeneration) || (value.documentGeneration as number) < 1 || !Number.isSafeInteger(value.observationEpoch) || (value.observationEpoch as number) < 1) throw new Error("browser screenshot identity 无效");
	if (!record(value.viewport)) throw new Error("browser screenshot viewport 无效");
	const rawViewport = value.viewport;
	if (!["width", "height", "pageX", "pageY", "scale"].every((key) => typeof rawViewport[key] === "number" && Number.isFinite(rawViewport[key]))) throw new Error("browser screenshot viewport 无效");
	const viewport = { width: rawViewport.width as number, height: rawViewport.height as number, pageX: rawViewport.pageX as number, pageY: rawViewport.pageY as number, scale: rawViewport.scale as number };
	if (viewport.width <= 2 || viewport.height <= 2 || viewport.scale <= 0) throw new Error("browser screenshot viewport 无效");
	const plain = Buffer.from(value.data, "base64");
	if (plain.length < 4 || plain.length > maxBytes || plain[0] !== 0xff || plain[1] !== 0xd8) throw new Error("browser screenshot payload 无效或超限");
	return { schemaVersion: 1, kind: "rotom-browser-screenshot", tabName, tabId: value.tabId as number, documentGeneration: value.documentGeneration as number, observationEpoch: value.observationEpoch as number, viewport, mimeType: "image/jpeg", data: value.data };
}

export interface BrowserScreenshotArtifactV1 {
	schemaVersion: 1;
	kind: "rotom-browser-screenshot-artifact";
	artifactId: string;
	mimeType: "image/jpeg";
	bytes: number;
	sha256: string;
	encryptedAtRest: true;
}

export class BrowserArtifactStoreV1 {
	readonly rootDir: string;
	#key = randomBytes(32);
	#files = new Map<string, string>();
	#closed = false;
	#pending = new Set<Promise<BrowserScreenshotArtifactV1>>();
	#closing?: Promise<void>;

	private constructor(rootDir: string) { this.rootDir = rootDir; }

	static async open(): Promise<BrowserArtifactStoreV1> {
		const root = await mkdtemp(join(tmpdir(), "rotom-browser-artifacts-"));
		await chmod(root, 0o700);
		const info = await lstat(root);
		if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error("browser artifact root 不是 private directory");
		return new BrowserArtifactStoreV1(root);
	}

	async storeScreenshot(value: unknown): Promise<BrowserScreenshotArtifactV1> {
		if (this.#closed) throw new Error("browser artifact store 已关闭");
		const pending = this.#storeScreenshot(value);
		this.#pending.add(pending);
		try { return await pending; } finally { this.#pending.delete(pending); }
	}

	async #storeScreenshot(value: unknown): Promise<BrowserScreenshotArtifactV1> {
		const screenshot = validateBrowserScreenshotV1(value);
		const plain = Buffer.from(screenshot.data, "base64");
		const artifactId = `pi1_browser_artifact_${randomUUID()}`;
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
		const aad = Buffer.from(`${artifactId}\0image/jpeg\0${plain.length}`, "utf8");
		cipher.setAAD(aad);
		const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
		const tag = cipher.getAuthTag();
		const path = join(this.rootDir, `${artifactId}.bin`);
		const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
		this.#files.set(artifactId, path);
		try {
			await handle.writeFile(Buffer.concat([Buffer.from("PIBRART1", "ascii"), iv, tag, ciphertext]));
			await handle.sync();
		} finally { await handle.close(); }
		if (this.#closed) throw new Error("browser artifact store 已关闭; screenshot publication retired");
		return { schemaVersion: 1, kind: "rotom-browser-screenshot-artifact", artifactId, mimeType: "image/jpeg", bytes: plain.length, sha256: createHash("sha256").update(plain).digest("hex"), encryptedAtRest: true };
	}

	close(): Promise<void> {
		if (this.#closing) return this.#closing;
		this.#closed = true;
		return this.#closing = this.#cleanup();
	}

	async #cleanup(): Promise<void> {
		// Drain only this store's admitted I/O; close is not cancellation of writes.
		await Promise.allSettled([...this.#pending]);
		const errors: unknown[] = [];
		for (const path of this.#files.values()) {
			try { const info = await lstat(path); if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("browser artifact identity 漂移"); await unlink(path); }
			catch (error) { errors.push(error); }
		}
		this.#files.clear();
		try { await rmdir(this.rootDir); } catch (error) { errors.push(error); }
		this.#key.fill(0);
		if (errors.length) throw new AggregateError(errors, "browser artifact cleanup 未完整确认");
	}
}
