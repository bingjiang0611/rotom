/*
 * SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
 * SPDX-License-Identifier: MIT
 */

import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as pi from "@earendil-works/pi-coding-agent";

// Rotom exposes the native resolvers. Older Pi hosts (including the upstream
// development dependency) only support the single normalized path below.
const paths = pi as {
	resolveToCwd?: (path: string, cwd: string) => string;
	readCandidates?: (path: string, cwd: string) => readonly { absolutePath: string }[];
};

const queueTails = new Map<string, Promise<void>>();
let registration = Promise.resolve();
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
const WINDOWS_SHELL_DRIVE = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i;

function normalizeToolPath(filePath: string): string {
	const normalized = filePath.replace(UNICODE_SPACES, " ");
	return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

/**
 * Git Bash, MSYS, Cygwin, and WSL hand Pi paths like `/c/src/app.ts`. On
 * Windows, Pi's built-in mutation tools convert those to a native drive path
 * before touching the filesystem, so the queue and hash guard must convert them
 * the same way or they address a file the mutation never wrote.
 */
export function normalizeWindowsShellPath(filePath: string): string {
	if (process.platform !== "win32") return filePath;
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = WINDOWS_SHELL_DRIVE.exec(filePath);
	if (!match?.[1]) return filePath;
	return `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
}

export function resolveToolPath(cwd: string, filePath: string): string {
	if (paths.resolveToCwd) return paths.resolveToCwd(filePath, cwd);
	const stripped = normalizeWindowsShellPath(normalizeToolPath(filePath));
	// Pi accepts file URLs; the queue and hash guard must use the same target.
	const expanded = stripped.startsWith("file://") ? fileURLToPath(stripped) : stripped;
	if (expanded === "~") return homedir();
	if (expanded.startsWith("~/") || (process.platform === "win32" && expanded.startsWith("~\\"))) {
		return resolve(homedir(), expanded.slice(2));
	}
	return resolve(cwd, expanded);
}

export function editPaths(cwd: string, filePath: string): string[] {
	return paths.readCandidates?.(filePath, cwd).map(({ absolutePath }) => absolutePath) ?? [resolveToolPath(cwd, filePath)];
}

function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

async function canonicalQueueKey(filePath: string): Promise<string> {
	const resolvedPath = resolve(filePath);
	let current = resolvedPath;
	const missingSegments: string[] = [];

	while (true) {
		try {
			return resolve(await realpath(current), ...missingSegments);
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
			const parent = dirname(current);
			if (parent === current) return resolvedPath;
			missingSegments.unshift(basename(current));
			current = parent;
		}
	}
}

/**
 * Reserve all spellings before Pi chooses the edit target. Register in call
 * order even if one lookup is slower. Only overlapping operations wait for
 * each other's mutations and commands.
 */
export async function withFusedFileQueue<T>(filePath: string | readonly string[], work: () => Promise<T>): Promise<T> {
	const candidates = typeof filePath === "string" ? [filePath] : filePath;
	const lookup = registration.then(() => Promise.all(candidates.map(async (path, i) => {
		let key: string;
		try {
			key = await canonicalQueueKey(path);
		} catch (error) {
			// An unusable fallback must not prevent editing the literal path.
			if (i === 0) throw error;
			key = resolve(path);
		}
		return process.platform === "win32" ? key.toLowerCase() : key;
	})));
	registration = lookup.then(() => {}, () => {});
	const keys = new Set(await lookup);
	const previous = Promise.all([...keys].map((key) => queueTails.get(key)));
	let release!: () => void;
	const owned = new Promise<void>((resolveOwned) => {
		release = resolveOwned;
	});
	const tail = previous.then(() => owned);
	for (const key of keys) queueTails.set(key, tail);

	await previous;
	try {
		return await work();
	} finally {
		release();
		for (const key of keys) {
			if (queueTails.get(key) === tail) queueTails.delete(key);
		}
	}
}
