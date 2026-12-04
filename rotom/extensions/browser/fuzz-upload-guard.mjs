// Fuzz target: rotom/extensions/browser/upload-guard.ts.
//
// The file system is a stub, so this target is pure input: it decides only whether the
// guard refuses, and never depends on what is really on disk. A verdict of `ok: true`
// for anything other than a plain regular file with a clean name is the failure the
// target exists to catch.

import { isAbsolute, resolve } from "node:path";
import { inspectUploadPathV1, MAX_UPLOAD_FILES_V1, validateUploadPathsV1 } from "./upload-guard.ts";

// Secret-shaped names the guard must refuse, spelled independently of its own patterns
// so a narrowed pattern list breaks this target instead of quietly agreeing with it.
const DENIED_COMPONENTS = [".env", ".env.local", "server.pem", "client.key", "id_rsa", "id_ed25519", ".ssh", ".aws", ".gnupg", ".netrc", ".npmrc"];

const CLEAN_SEGMENTS = ["tmp", "work", "notes.txt", "report-2024.pdf", "a", "x y", "naïve.md", "日本語.txt"];
const HOSTILE_SEGMENTS = [
	...DENIED_COMPONENTS,
	"..",
	".",
	"%2e%2e",
	"notes.txt\x00.png",
	"\x00",
	"\ud800",
	"e\u0301",
	" ",
	"a".repeat(300),
	".git",
	"~",
	"CON",
	"＄PATH",
];
const VARIANTS = ["plain", "symlink", "directory", "hardlink", "realpath-mismatch", "realpath-rejects", "missing", "size-unsafe", "denied-realpath"];

const missing = () => {
	const error = new Error("ENOENT");
	error.code = "ENOENT";
	return error;
};

/** Stub fs triple for one variant; every variant is a plausible on-disk state. */
function stubFs(variant) {
	const info = (values) => async () => ({ isSymbolicLink: () => false, isFile: () => true, nlink: 1, size: 16, ...values });
	if (variant === "missing") return { lstat: async () => { throw missing(); } };
	if (variant === "symlink") return { lstat: info({ isSymbolicLink: () => true }) };
	if (variant === "directory") return { lstat: info({ isFile: () => false }) };
	if (variant === "hardlink") return { lstat: info({ nlink: 2 }) };
	if (variant === "realpath-mismatch") return { lstat: info({}), realpath: async (path) => `${path}/other.txt` };
	if (variant === "realpath-rejects") return { lstat: info({}), realpath: async () => { throw missing(); } };
	if (variant === "denied-realpath") return { lstat: info({}), realpath: async (path) => `/home/user/.ssh/${path.replace(/.*\//u, "")}` };
	if (variant === "size-unsafe") return { lstat: info({}), realpath: async (path) => path, stat: async () => ({ size: 2 ** 60 }) };
	return { lstat: info({}), realpath: async (path) => path, stat: async () => ({ size: 16 }) };
}

/** Independent oracle: does this path spelling name a secret-shaped component? */
function namesDeniedComponent(path) {
	return resolve(path).split("/").filter(Boolean).some((component) => {
		const lowered = component.toLowerCase();
		return DENIED_COMPONENTS.some((denied) => lowered === denied || lowered.startsWith(".env"));
	});
}

function inputPath(value) {
	return typeof value === "string" && isAbsolute(value) && !value.includes("\x00") && !namesDeniedComponent(value);
}

function pick(rng, list) {
	return list[Math.floor(rng() * list.length) % list.length];
}

/** Build one candidate path spelling from the hostile alphabet, absolute or not. */
function generatePath(rng) {
	const depth = 1 + Math.floor(rng() * 4);
	const segments = [pick(rng, ["tmp", "Users", "home", "work", "private", ""])];
	for (let index = 0; index < depth; index += 1) segments.push(rng() < 0.55 ? pick(rng, HOSTILE_SEGMENTS) : pick(rng, CLEAN_SEGMENTS));
	const body = segments.join("/");
	return rng() < 0.8 ? `/${body}` : body;
}

const NON_STRING_PATHS = [
	null,
	undefined,
	42,
	Number.NaN,
	Symbol("upload"),
	Symbol(),
	Object.create(null),
	{ toString() { throw new Error("hostile toString"); } },
	["/tmp/notes.txt"],
	new String("/tmp/notes.txt"),
	true,
	{ path: "/tmp/notes.txt" },
	{ __proto__: { polluted: true }, path: "/tmp/notes.txt" },
];

export const uploadGuardFuzzTarget = {
	name: "upload-guard",
	seeds: [
		{ path: "/tmp/notes.txt", variant: "plain" },
		{ path: "/tmp/../tmp/notes.txt", variant: "plain" },
		{ path: "/tmp/.env", variant: "plain" },
		{ path: "/home/user/.ssh/id_rsa", variant: "plain" },
		{ path: "/tmp/notes.txt\x00.png", variant: "plain" },
		{ path: "tmp/notes.txt", variant: "plain" },
		{ path: "", variant: "plain" },
		{ path: "/tmp/notes.txt", variant: "symlink" },
		{ path: "/tmp/notes.txt", variant: "hardlink" },
		{ path: "/tmp/notes.txt", variant: "directory" },
		{ path: "/tmp/notes.txt", variant: "missing" },
		{ path: "/tmp/notes.txt", variant: "realpath-mismatch" },
		{ path: "/tmp/notes.txt", variant: "denied-realpath" },
		{ path: "/tmp/notes.txt", variant: "size-unsafe" },
		{ path: "/tmp/\ud800notes.txt", variant: "plain" },
		// A non-string path used to reach `String(path)` while building the refusal text;
		// an object without a primitive conversion made that throw instead of refuse.
		{ path: Object.create(null), variant: "plain" },
		{ path: { toString() { throw new Error("hostile toString"); } }, variant: "plain" },
	],
	generate(rng) {
		if (rng() < 0.25) {
			const path = pick(rng, NON_STRING_PATHS);
			return { path, variant: "plain" };
		}
		return { path: generatePath(rng), variant: pick(rng, VARIANTS) };
	},
	async check(input) {
		const { path, variant } = input;
		let verdict;
		try {
			verdict = await inspectUploadPathV1(path, stubFs(variant));
		}
		catch (error) {
			// The contract of this function is a verdict object, never a throw: a path the
			// model asked to upload must produce "why not", not an exception.
			throw new Error(`inspectUploadPathV1 抛出异常而不是返回拒绝理由：${error instanceof Error ? error.message : String(error)}`);
		}
		if (verdict === null || typeof verdict !== "object") throw new Error("inspectUploadPathV1 未返回对象");
		if (verdict.ok !== true && verdict.ok !== false) throw new Error(`inspectUploadPathV1 返回无效 ok：${String(verdict.ok)}`);
		if (verdict.ok === false) {
			if (typeof verdict.reason !== "string" || verdict.reason.length === 0) throw new Error("拒绝时缺少 reason");
			return;
		}
		if (variant !== "plain") throw new Error(`非普通文件状态 ${variant} 被接受`);
		if (!inputPath(path)) throw new Error(`不安全路径被接受：${describePath(path)}`);
		if (typeof verdict.path !== "string" || !isAbsolute(verdict.path)) throw new Error("接受时返回的 path 不是绝对路径");
		if (verdict.size !== 16) throw new Error(`接受时 size 不是测得的字节数：${String(verdict.size)}`);

		// `validateUploadPathsV1` may throw (that is its structured refusal), but the throw
		// must be about the upload rather than an internal crash.
		try {
			const files = await validateUploadPathsV1({ paths: [path], allowUpload: true }, stubFs(variant));
			if (!Array.isArray(files) || files.length !== 1) throw new Error("接受时返回的文件数量不对");
		}
		catch (error) {
			if (!(error instanceof Error)) throw new Error("validateUploadPathsV1 抛出的不是 Error");
			if (/Cannot read|Cannot convert|is not a function/u.test(error.message)) throw new Error(`结构化拒绝变成了内部崩溃：${error.message}`);
		}
	},
};

function describePath(path) {
	return typeof path === "string" ? JSON.stringify(path) : Object.prototype.toString.call(path);
}

/** Request-level inputs: the array/count/allow rules live above the per-file verdict. */
export const uploadRequestFuzzTarget = {
	name: "upload-guard/request",
	seeds: [
		{ paths: ["/tmp/notes.txt"], allowUpload: true },
		{ paths: [], allowUpload: true },
		{ paths: ["/tmp/notes.txt", "/tmp/notes.txt"], allowUpload: true },
		{ paths: Array.from({ length: MAX_UPLOAD_FILES_V1 + 1 }, (_unused, index) => `/tmp/${index}.txt`), allowUpload: true },
		{ paths: ["/tmp/notes.txt"], allowUpload: false },
		{ paths: "/tmp/notes.txt", allowUpload: true },
		{ paths: [Object.create(null)], allowUpload: true },
		{ paths: [42, null, undefined], allowUpload: true },
		{ paths: ["/tmp/notes.txt"], allowUpload: true, extra: { polluted: true } },
	],
	generate(rng) {
		if (rng() < 0.2) return { paths: pick(rng, [null, undefined, "/tmp/x", 0, true, {}, Object.create(null)]), allowUpload: rng() < 0.5 };
		const count = Math.floor(rng() * (MAX_UPLOAD_FILES_V1 + 3));
		const paths = Array.from({ length: count }, () => (rng() < 0.7 ? "/tmp/notes.txt" : generatePath(rng)));
		return { paths: rng() < 0.85 ? paths : paths.join(","), allowUpload: rng() < 0.7 };
	},
	async check(input) {
		let files;
		try {
			files = await validateUploadPathsV1(input, stubFs("plain"));
		}
		catch (error) {
			if (!(error instanceof Error)) throw new Error("抛出的不是 Error");
			if (/Cannot read|Cannot convert|is not a function/u.test(error.message)) throw new Error(`结构化拒绝变成了内部崩溃：${error.message}`);
			return;
		}
		if (!Array.isArray(input?.paths)) throw new Error("非数组 paths 被接受");
		if (input.paths.length === 0) throw new Error("空 paths 被接受");
		if (input.paths.length > MAX_UPLOAD_FILES_V1) throw new Error("超过数量上限被接受");
		if (new Set(input.paths).size !== input.paths.length) throw new Error("重复 paths 被接受");
		if (input.allowUpload !== true) throw new Error("allowUpload=false 被接受");
		for (const path of input.paths) if (!inputPath(path)) throw new Error(`不安全路径被接受：${describePath(path)}`);
		if (files.length !== input.paths.length) throw new Error("返回文件数量与 paths 不符");
	},
};