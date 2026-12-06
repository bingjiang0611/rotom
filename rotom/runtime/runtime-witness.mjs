#!/usr/bin/env node
// Read-only runtime conformance witness (`rotom-runtime-witness/v1`).
//
// A witness is evidence, not a health check that can be rounded up. It keeps two
// questions apart on purpose:
//
//   static_ok      the install is complete: Pi fork identity, Node floor, native host
//                  manifest, third-party/Computer Use install identity.
//   runtime_state  what answered just now: ready | degraded | unavailable | unknown.
//
// Every probe is read-only and time-boxed. Nothing here asks for a TCC prompt, launches
// a browser or the Computer Use helper, touches the desktop, or reads page/window text.
// A probe that cannot answer says `unknown` instead of guessing, and `degraded` or
// `unavailable` is never folded into "all green": one non-ok probe keeps the derived
// state out of `ready`.
//
// Detail strings are an allowlist of diagnostic tokens. Paths, environment values,
// window titles and page content never enter the witness, so the JSON can be attached
// to a report without redaction.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, lstat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MINIMUM_NODE_VERSION, VERIFIED_THIRD_PARTY_PACKAGES } from "./product-config.mjs";
import { resolveInstalledPi, verifyDistributionContract } from "./resolve-installed-pi.mjs";
import { browserRelaySocketPathV1 } from "../extensions/browser/platform-paths.mjs";

export const RUNTIME_WITNESS_SCHEMA_V1 = "rotom-runtime-witness/v1";

/** Probe statuses, ordered worst-last: the derived state is the worst one observed. */
const STATUS_ORDER = ["ok", "unknown", "degraded", "unavailable"];
const DERIVED_STATE = ["ready", "unknown", "degraded", "unavailable"];

/** Which probes belong to which scope; `static` probes decide `static_ok`. */
const SCOPE_PROBES = {
	runtime: {
		static: ["pi_identity", "node_runtime", "browser_native_host", "computer_use_install"],
		runtime: ["browser_relay", "computer_use_helper", "system_permissions"],
	},
	browser: { static: ["browser_native_host"], runtime: ["browser_relay"] },
};

const DETAIL_TOKENS = new Set([
	"timeout", "probe-failed", "missing", "identity-mismatch", "unsupported-node", "malformed-version",
	"not-registered", "registration-stale", "relay-unreachable", "version-mismatch",
	"declared-protocol-unreadable", "declared-protocol-invalid", "helper-not-installed",
	"helper-unreadable", "helper-stale", "platform-unverified",
	"tcc-unreadable", "permission-not-granted", "probe-unavailable",
]);

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const COMPUTER_USE_PACKAGE = "@injaneity/pi-computer-use";

class ProbeTimeout extends Error {
	constructor(timeoutMs) { super(`probe timed out after ${timeoutMs}ms`); this.name = "ProbeTimeout"; }
}

function clampTimeout(value) {
	return Number.isSafeInteger(value) ? Math.max(100, Math.min(10_000, value)) : DEFAULT_PROBE_TIMEOUT_MS;
}

/** Race one probe against a hard deadline; the deadline never keeps the process alive. */
function withProbeTimeout(operation, timeoutMs) {
	let timer;
	const deadline = new Promise((_resolve, reject) => {
		timer = setTimeout(() => reject(new ProbeTimeout(timeoutMs)), timeoutMs);
		timer.unref?.();
	});
	return Promise.race([operation(), deadline]).finally(() => clearTimeout(timer));
}

function probe(status, detail) {
	if (!STATUS_ORDER.includes(status)) throw new Error(`invalid probe status ${String(status)}`);
	if (detail !== undefined && !DETAIL_TOKENS.has(detail)) throw new Error(`probe detail is not an allowlisted token: ${String(detail)}`);
	return detail === undefined ? { status } : { status, detail };
}

/** Drop anything a probe accidentally added; the witness stays a closed vocabulary. */
export function sanitizeProbeV1(value) {
	const status = STATUS_ORDER.includes(value?.status) ? value.status : "unknown";
	const detail = DETAIL_TOKENS.has(value?.detail) ? value.detail : undefined;
	const protocol = Number.isSafeInteger(value?.protocol) && value.protocol >= 0 && value.protocol <= 1_000 ? value.protocol : undefined;
	return { status, ...(detail === undefined ? {} : { detail }), ...(protocol === undefined ? {} : { protocol }) };
}

function failedProbe(error) {
	if (error instanceof ProbeTimeout) return probe("unknown", "timeout");
	return probe("unknown", "probe-failed");
}

function semverAtLeast(actual, minimum) {
	const parse = (value) => {
		const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(typeof value === "string" ? value : "");
		return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
	};
	const parsedActual = parse(actual);
	const parsedMinimum = parse(minimum);
	if (parsedActual === undefined || parsedMinimum === undefined) return undefined;
	for (let index = 0; index < 3; index += 1) {
		if (parsedActual[index] > parsedMinimum[index]) return true;
		if (parsedActual[index] < parsedMinimum[index]) return false;
	}
	return true;
}

/** Node runtime floor: a static property of the install, not a live probe. */
export function probeNodeRuntimeV1({ nodeVersion = process.versions.node, minimum = MINIMUM_NODE_VERSION } = {}) {
	const supported = semverAtLeast(nodeVersion, minimum);
	if (supported === undefined) return probe("unknown", "malformed-version");
	return supported ? probe("ok") : probe("unavailable", "unsupported-node");
}

/** Pi fork identity: the installed product still matches the declared distribution. */
export async function probePiIdentityV1({ root, timeoutMs } = {}) {
	try {
		// Distribution identity alone does not prove the fork is unpacked, so the same probe
		// resolves the bundled Pi and would rather say "not installed" than "ready".
		await withProbeTimeout(async () => {
			await verifyDistributionContract(root);
			await resolveInstalledPi(root);
		}, clampTimeout(timeoutMs));
		return probe("ok");
	}
	catch (error) {
		if (error instanceof ProbeTimeout) return probe("unknown", "timeout");
		if (error?.code === "ENOENT" || /缺少 rotom 随附的 Pi fork/u.test(error?.message ?? "")) return probe("unavailable", "missing");
		return probe("unavailable", "identity-mismatch");
	}
}

async function jsonFile(path) {
	const info = await lstat(path);
	if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) throw new Error("not a plain file");
	return JSON.parse(await readFile(path, "utf8"));
}

/**
 * Native host registration versus live relay connectivity, read through the shipped
 * installer's `status` mode: it only stats and reads files, and an unreadable or stale
 * registration is reported as such instead of being retried or repaired.
 */
export async function probeBrowserNativeHostV1({ installerPath, home = homedir(), timeoutMs, nodeExecutable = process.execPath } = {}) {
	const timeout = clampTimeout(timeoutMs);
	try {
		const stdout = await new Promise((resolve, reject) => {
			execFile(nodeExecutable, [installerPath, "status"], { env: { HOME: home }, timeout, maxBuffer: 16 * 1024, encoding: "utf8" }, (error, output) => error ? reject(error) : resolve(output));
		});
		const result = JSON.parse(stdout);
		if (result?.installed === true) return probe("ok");
		if (result?.registrationValid === true) return probe("degraded", "registration-stale");
		return probe("unavailable", "not-registered");
	}
	catch (error) {
		if (error?.code === "ETIMEDOUT" || error?.killed === true) return probe("unknown", "timeout");
		return probe("unknown", "probe-failed");
	}
}

/** Live connectivity: a plain socket accept on the relay's own path, no handshake write. */
export async function probeBrowserRelayV1({ socketPath = browserRelaySocketPathV1(), timeoutMs } = {}) {
	const timeout = clampTimeout(timeoutMs);
	return await new Promise((resolve) => {
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolve(value);
		};
		const socket = connect(socketPath);
		socket.setTimeout(timeout);
		socket.once("connect", () => finish(probe("ok")));
		socket.once("timeout", () => finish(probe("unknown", "timeout")));
		socket.once("error", (error) => {
			if (error?.code === "ENOENT" || error?.code === "ECONNREFUSED") finish(probe("unavailable", "relay-unreachable"));
			else finish(probe("unknown", "probe-failed"));
		});
	});
}

async function installedComputerUseDir(root) {
	const scoped = root === undefined ? undefined : join(root, "extensions/third-party/node_modules", COMPUTER_USE_PACKAGE);
	if (scoped === undefined) throw new Error("root is required");
	const info = await lstat(scoped);
	if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("not an installed package directory");
	return scoped;
}

/** Third-party install identity: the vendored Computer Use copy is the declared version. */
export async function probeComputerUseInstallV1({ root, timeoutMs } = {}) {
	const expected = VERIFIED_THIRD_PARTY_PACKAGES[COMPUTER_USE_PACKAGE]?.version;
	try {
		const directory = await withProbeTimeout(() => installedComputerUseDir(root), clampTimeout(timeoutMs));
		const manifest = await jsonFile(join(directory, "package.json"));
		if (typeof expected !== "string") return probe("unknown", "probe-unavailable");
		return manifest?.version === expected ? probe("ok") : probe("unavailable", "version-mismatch");
	}
	catch (error) {
		if (error instanceof ProbeTimeout) return probe("unknown", "timeout");
		return probe("unavailable", "missing");
	}
}

async function plainFileBytes(path, maxBytes = 32 * 1024 * 1024) {
	const info = await lstat(path);
	if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) throw new Error("not a plain file");
	return await readFile(path);
}

function sha256Hex(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

/**
 * Verify both the declared helper protocol and the installed macOS helper bundle.
 *
 * The helper itself is never launched: starting it would spawn a second helper beside a
 * live session. Checking the on-disk bundle against the bundled prebuilt archive catches
 * missing or stale helpers read-only without prompting TCC.
 */
export async function probeComputerUseHelperV1({
	root,
	home = homedir(),
	helperAppPaths,
	platform = process.platform,
	timeoutMs,
} = {}) {
	try {
		return await withProbeTimeout(async () => {
			const directory = await installedComputerUseDir(root);
			const source = await readFile(join(directory, "src/platform/macos/helper.ts"), "utf8");
			const match = /export const HELPER_PROTOCOL_VERSION = (\d+);/u.exec(source);
			if (match === null) return probe("unknown", "declared-protocol-unreadable");
			const protocol = Number(match[1]);
			if (!Number.isSafeInteger(protocol) || protocol < 1 || protocol > 1_000) return probe("unknown", "declared-protocol-invalid");
			if (platform !== "darwin") return { ...probe("unknown", "platform-unverified"), protocol };
			const candidates = Array.isArray(helperAppPaths) ? helperAppPaths : [join(home, "Applications/pi-computer-use.app"), "/Applications/pi-computer-use.app"];
			let installedApp;
			for (const candidate of candidates) {
				try {
					const info = await lstat(candidate);
					if (!info.isDirectory() || info.isSymbolicLink()) return { ...probe("degraded", "helper-unreadable"), protocol };
					installedApp = candidate;
					break;
				}
				catch (error) {
					if (error?.code === "ENOENT") continue;
					return { ...probe("degraded", "helper-unreadable"), protocol };
				}
			}
			if (installedApp === undefined) return { ...probe("unavailable", "helper-not-installed"), protocol };
			let targetInfo;
			let targetBinary;
			try {
				targetInfo = await plainFileBytes(join(installedApp, "Contents/Info.plist"), 2 * 1024 * 1024);
				targetBinary = await plainFileBytes(join(installedApp, "Contents/MacOS/bridge"));
			}
			catch {
				return { ...probe("degraded", "helper-unreadable"), protocol };
			}
			const bundledApp = join(directory, "prebuilt/macos/universal/pi-computer-use.app");
			const bundledPresent = await lstat(bundledApp).then((info) => info.isDirectory() && !info.isSymbolicLink()).catch(() => false);
			if (bundledPresent) {
				let sourceInfo;
				let sourceBinary;
				try {
					sourceInfo = await plainFileBytes(join(bundledApp, "Contents/Info.plist"), 2 * 1024 * 1024);
					sourceBinary = await plainFileBytes(join(bundledApp, "Contents/MacOS/bridge"));
				}
				catch {
					return { ...probe("unknown", "probe-failed"), protocol };
				}
				const expectedHash = sha256Hex(sourceBinary);
				const stamp = await plainFileBytes(join(installedApp, "Contents/Resources/source.sha256"), 4096)
					.then((bytes) => bytes.toString("utf8").trim())
					.catch(() => undefined);
				const binaryMatches = stamp === expectedHash || sha256Hex(targetBinary) === expectedHash;
				if (!targetInfo.equals(sourceInfo) || !binaryMatches) return { ...probe("degraded", "helper-stale"), protocol };
			}
			return { status: "ok", protocol };
		}, clampTimeout(timeoutMs));
	}
	catch (error) {
		if (error instanceof ProbeTimeout) return probe("unknown", "timeout");
		return probe("unknown", "declared-protocol-unreadable");
	}
}

/**
 * Read-only system permission evidence from the system macOS TCC database.
 *
 * Accessibility and Screen Recording grants live in `/Library/Application Support/com.apple.TCC/TCC.db`
 * (not the per-user TCC.db). The query aggregates to a distinct service count, so no
 * client identity, path or grant row enters the witness. An unreadable database (no Full
 * Disk Access) stays `unknown`, never "granted".
 */
export async function probeSystemPermissionsV1({
	platform = process.platform,
	databasePath = "/Library/Application Support/com.apple.TCC/TCC.db",
	timeoutMs,
	sqlite = "/usr/bin/sqlite3",
} = {}) {
	if (platform !== "darwin") return probe("unknown", "platform-unverified");
	const query = "select count(distinct service) from access where service in ('kTCCServiceAccessibility','kTCCServiceScreenCapture') and auth_value=2 and client like '%pi-computer-use%';";
	const timeout = clampTimeout(timeoutMs);
	try {
		const stdout = await new Promise((resolve, reject) => {
			execFile(sqlite, ["-readonly", databasePath, query], { timeout, maxBuffer: 4 * 1024, encoding: "utf8" }, (error, output) => error ? reject(error) : resolve(output));
		});
		const granted = Number(stdout.trim());
		if (!Number.isSafeInteger(granted) || granted < 0) return probe("unknown", "tcc-unreadable");
		return granted >= 2 ? probe("ok") : probe("degraded", "permission-not-granted");
	}
	catch (error) {
		if (error?.code === "ETIMEDOUT" || error?.killed === true) return probe("unknown", "timeout");
		if (error?.code === "ENOENT") return probe("unknown", "probe-unavailable");
		return probe("unknown", "tcc-unreadable");
	}
}

/**
 * Derive the two headline fields from probes that actually ran.
 *
 * `static_ok` is only the install-completeness question. `runtime_state` is the worst
 * status among every probe in scope, so a stale or unreachable component can never be
 * reported as ready, and one missing answer makes it `unknown` rather than green.
 */
export function deriveRuntimeWitnessV1({ scope = "runtime", probes } = {}) {
	const layout = SCOPE_PROBES[scope] ?? SCOPE_PROBES.runtime;
	const names = [...layout.static, ...layout.runtime];
	for (const name of names) if (!(name in probes)) throw new Error(`witness is missing probe ${name}`);
	const worst = Math.max(...names.map((name) => STATUS_ORDER.indexOf(probes[name].status)));
	return {
		schema: RUNTIME_WITNESS_SCHEMA_V1,
		scope,
		static_ok: layout.static.every((name) => probes[name].status === "ok"),
		runtime_state: DERIVED_STATE[worst],
	};
}

function sanitizeVersions(value) {
	const versions = {};
	for (const key of ["node", "pi", "computerUse", "helperProtocol"]) {
		const entry = value?.[key];
		if (typeof entry === "string" && entry.length > 0 && entry.length <= 64 && /^[0-9A-Za-z.+_-]+$/u.test(entry)) versions[key] = entry;
		else if (typeof entry === "number" && Number.isSafeInteger(entry)) versions[key] = entry;
	}
	return versions;
}

/** Full read-only witness for one product root. Never writes, never spawns a browser. */
export async function collectRuntimeWitnessV1(options = {}) {
	// This file ships as <product>/runtime/runtime-witness.mjs, so the product root is its parent.
	const root = options.root ?? join(dirname(fileURLToPath(import.meta.url)), "..");
	const home = options.home ?? homedir();
	const timeoutMs = clampTimeout(options.timeoutMs);
	const installerPath = join(root, "extensions/browser/install-chrome-relay.mjs");
	const platform = options.platform ?? process.platform;
	const [piIdentity, browserNativeHost, browserRelay, computerUseInstall, computerUseHelper, systemPermissions] = await Promise.all([
		probePiIdentityV1({ root, timeoutMs }).catch(failedProbe),
		probeBrowserNativeHostV1({ installerPath, home, timeoutMs }).catch(failedProbe),
		probeBrowserRelayV1({ socketPath: options.socketPath ?? browserRelaySocketPathV1({ home }), timeoutMs }).catch(failedProbe),
		probeComputerUseInstallV1({ root, timeoutMs }).catch(failedProbe),
		probeComputerUseHelperV1({ root, home, helperAppPaths: options.helperAppPaths, platform, timeoutMs }).catch(failedProbe),
		probeSystemPermissionsV1({ platform, databasePath: options.tccDatabasePath, timeoutMs }).catch(failedProbe),
	]);
	const probes = {
		pi_identity: sanitizeProbeV1(piIdentity),
		node_runtime: sanitizeProbeV1(probeNodeRuntimeV1({ nodeVersion: options.nodeVersion ?? process.versions.node })),
		browser_native_host: sanitizeProbeV1(browserNativeHost),
		browser_relay: sanitizeProbeV1(browserRelay),
		computer_use_install: sanitizeProbeV1(computerUseInstall),
		computer_use_helper: sanitizeProbeV1(computerUseHelper),
		system_permissions: sanitizeProbeV1(systemPermissions),
	};
	const versionManifest = await jsonFile(join(root, "runtime/pi/package.json")).catch(() => undefined);
	return {
		...deriveRuntimeWitnessV1({ scope: "runtime", probes }),
		generatedAt: new Date().toISOString(),
		probes,
		versions: sanitizeVersions({
			node: process.versions.node,
			pi: typeof versionManifest?.version === "string" ? versionManifest.version : undefined,
			computerUse: VERIFIED_THIRD_PARTY_PACKAGES[COMPUTER_USE_PACKAGE]?.version,
			...(probes.computer_use_helper.protocol === undefined ? {} : { helperProtocol: probes.computer_use_helper.protocol }),
		}),
	};
}

function isDirectEntry() {
	if (!process.argv[1]) return false;
	try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
	catch { return false; }
}

if (isDirectEntry()) {
	const args = process.argv.slice(2);
	const rootIndex = args.indexOf("--root");
	const root = rootIndex === -1 ? undefined : args[rootIndex + 1];
	// Exit code stays 0: the state is the payload, and a degraded runtime is a result,
	// not a crash. Callers that need a gate read `static_ok`/`runtime_state`.
	const witness = await collectRuntimeWitnessV1(root === undefined ? {} : { root });
	process.stdout.write(`${JSON.stringify(witness, null, 2)}\n`);
}