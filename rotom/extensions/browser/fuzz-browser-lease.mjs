// Fuzz target: rotom/extensions/browser/browser-lease.ts + browser-policy.ts.
//
// Two arms. The pure arm parses origins, patterns, capabilities and expiry without any
// I/O. The file arm rewrites one lease/policy file per input, so malformed JSON, the old
// string-origin format and schema drift all reach the real read path.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	BROWSER_LEASE_CAPABILITIES_V1,
	checkBrowserLeaseV1,
	leaseOriginV1,
	readBrowserLeaseV1,
	safeBrowserLeaseTokenV1,
} from "./browser-lease.ts";
import {
	decideBrowserPolicyV1,
	isLocalOriginV1,
	policyMatchesOriginV1,
	policyOriginV1,
	sanitizePolicyPatternV1,
} from "./browser-policy.ts";

const HOSTS = ["example.test", "sub.example.test", "Example.TEST", "localhost", "127.0.0.1", "[::1]", "example.test:8443", "", " ", "a..b", "*.example.test", "xn--exmple-cua.test", "例え.test"];
const SCHEMES = ["http:", "https:", "file:", "javascript:", "data:", "chrome-extension:", "about:", ""];
const HOSTILE_ORIGINS = [
	"https://example.test",
	"https://example.test/",
	"HTTPS://EXAMPLE.TEST",
	"https://example.test:8443",
	"https://sub.example.test",
	"https://example.test.evil.test",
	"https://example.test\x00.evil.test",
	"https://user:pass@example.test",
	"https://example.test\n",
	"//example.test",
	"null",
	"*",
	"\ud800",
	"https://ex\u0000ample.test",
	"file:///etc/passwd",
	"javascript:alert(1)",
];

const CAPABILITIES = [...BROWSER_LEASE_CAPABILITIES_V1, "admin", "READ", "", null, 1, {}];

function pick(rng, list) {
	return list[Math.floor(rng() * list.length) % list.length];
}

function generateOriginLike(rng) {
	const roll = rng();
	if (roll < 0.35) return pick(rng, HOSTILE_ORIGINS);
	if (roll < 0.5) return pick(rng, [null, undefined, 42, Object.create(null), true, {}, ["https://example.test"]]);
	return `${pick(rng, SCHEMES)}//${pick(rng, HOSTS)}${rng() < 0.4 ? `:${pick(rng, [0, 1, 80, 443, 8443, 65535, 65536, -1, 1.5])}` : ""}${rng() < 0.3 ? pick(rng, ["/", "/path", "/a?b=c#d", "/../.."]) : ""}`;
}

function generateCapabilities(rng) {
	if (rng() < 0.15) return pick(rng, [null, undefined, "read", 1, { read: true }]);
	const count = Math.floor(rng() * 5);
	return Array.from({ length: count }, () => pick(rng, CAPABILITIES));
}

function generateLease(rng) {
	if (rng() < 0.15) return pick(rng, [null, undefined, 42, "lease", [], Object.create(null)]);
	// Sanitized leases always carry a capability array: `checkBrowserLeaseV1` is a reader
	// of what the sanitizer produced, so the generator must not invent other shapes.
	const origins = Array.from({ length: Math.floor(rng() * 3) }, () => {
		const capabilities = generateCapabilities(rng);
		return {
			origin: rng() < 0.85 ? pick(rng, ["https://example.test", "https://sub.example.test", "http://localhost:3000", "https://evil.test"]) : generateOriginLike(rng),
			capabilities: Array.isArray(capabilities) ? capabilities.filter((capability) => BROWSER_LEASE_CAPABILITIES_V1.includes(capability)) : [],
		};
	});
	return {
		token: "tok_1",
		agentId: "tok_1",
		rootSessionId: "root_1",
		origins,
		allow: {
			devtools: rng() < 0.5,
			upload: rng() < 0.5,
			download: rng() < 0.5,
			...(rng() < 0.1 ? { interact: true } : {}),
		},
		maxTabs: Math.floor(rng() * 5),
		keepTabs: rng() < 0.5,
		expiresAt: pick(rng, [0, 1, 1_000, 1_700_000_000_000, Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]),
	};
}

/** A lease that was actually sanitized by the read path, or a hand-built one in the pure arm. */
function leaseIsUsable(lease, origin, capability, now) {
	if (lease === undefined) return false;
	if (!(lease.expiresAt > now)) return false;
	if ((capability === "devtools" || capability === "upload" || capability === "download") && !lease.allow[capability]) return false;
	if (!origin) return false;
	const entry = lease.origins.find((candidate) => candidate.origin === origin);
	if (entry === undefined) return false;
	return Array.isArray(entry.capabilities) && entry.capabilities.includes(capability);
}

export const leasePolicyFuzzTarget = {
	name: "browser-lease+policy",
	async setup() {
		const workspace = await mkdtemp(join(tmpdir(), "rotom-fuzz-lease-"));
		const relayDir = join(workspace, "relay");
		await mkdir(join(relayDir, "leases"), { recursive: true, mode: 0o700 });
		return {
			relayDir,
			async writeLeaseFile(text) {
				await writeFile(join(relayDir, "leases", "tok_1.json"), text, { mode: 0o600 });
			},
			async teardown() { await rm(workspace, { recursive: true, force: true }); },
		};
	},
	seeds: [
		{ arm: "origin", value: "https://example.test" },
		{ arm: "origin", value: "https://example.test\x00" },
		{ arm: "origin", value: "file:///etc/passwd" },
		{ arm: "pattern", value: "*.example.test" },
		{ arm: "pattern", value: "*.EXAMPLE.test" },
		{ arm: "pattern", value: "*." },
		{ arm: "pattern", value: "https://example.test" },
		{ arm: "lease", now: 1_700_000_000_000, lease: undefined, origin: "https://example.test", capability: "interact" },
		{ arm: "lease", now: 1000, lease: { expiresAt: 1000, allow: { devtools: true, upload: true, download: true }, origins: [{ origin: "https://example.test", capabilities: ["interact"] }] }, origin: "https://example.test", capability: "interact" },
		{ arm: "lease", now: 999, lease: { expiresAt: 1000, allow: { devtools: false, upload: false, download: false }, origins: [{ origin: "https://example.test", capabilities: ["read"] }] }, origin: "https://example.test", capability: "interact" },
		{ arm: "leasefile", text: "" },
		{ arm: "leasefile", text: "{" },
		{ arm: "leasefile", text: JSON.stringify({ schemaVersion: 1, kind: "rotom-browser-lease", token: "tok_1", rootSessionId: "r", origins: ["https://example.test"], allow: { devtools: false, upload: false, download: false }, maxTabs: 1, keepTabs: false, expiresAt: 9e15 }) },
		{ arm: "leasefile", text: JSON.stringify({ schemaVersion: 1, kind: "rotom-browser-lease", token: "other", rootSessionId: "r", origins: [], allow: {}, maxTabs: 1, keepTabs: false, expiresAt: 1 }) },
		{ arm: "leasefile", text: JSON.stringify({ schemaVersion: 1, kind: "rotom-browser-lease", token: "tok_1", rootSessionId: "r", origins: [{ origin: "https://example.test", capabilities: ["admin"] }], allow: { devtools: true, upload: true, download: true }, maxTabs: 1, keepTabs: false, expiresAt: 9e15 }) },
	],
	generate(rng) {
		const roll = rng();
		if (roll < 0.3) return { arm: "origin", value: generateOriginLike(rng) };
		if (roll < 0.55) {
			const value = rng() < 0.4 ? generateOriginLike(rng) : pick(rng, ["*.", "*", "", " ", "**.example.test", `*.example.test`, "https://example.test/path", "*." + "a".repeat(300)]);
			return { arm: "pattern", value };
		}
		if (roll < 0.85) return { arm: "lease", now: pick(rng, [0, 1000, 1_700_000_000_000, Number.NaN]), lease: generateLease(rng), origin: generateOriginLike(rng), capability: pick(rng, CAPABILITIES) };
		return { arm: "leasefile", text: leaseFileText(rng) };
	},
	async check(input, context) {
		if (input.arm === "origin") {
			const origin = leaseOriginV1(input.value);
			if (origin !== undefined) {
				if (typeof input.value !== "string") throw new Error("非字符串被解析成 origin");
				const url = new URL(origin);
				if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("非 http(s) 被解析成 origin");
				if (origin !== url.origin) throw new Error(`origin 不是规范化结果：${origin}`);
			}
			// Rendering a refusal later must not depend on the caller's object shape.
			safeBrowserLeaseTokenV1(input.value);
			return;
		}
		if (input.arm === "pattern") {
			const pattern = sanitizePolicyPatternV1(input.value);
			if (pattern === undefined) return;
			if (typeof input.value !== "string") throw new Error("非字符串被解析成 pattern");
			if (/[\x00]/u.test(input.value)) throw new Error("含 NUL 的值被解析成 pattern");
			if (pattern.startsWith("*.")) {
				const host = pattern.slice(2);
				if (host !== host.toLowerCase() || host.includes("/") || host.includes(":")) throw new Error(`通配符 pattern 未规范化：${pattern}`);
				// A wildcard covers subdomains only; the apex needs its own entry.
				if (policyMatchesOriginV1(pattern, `https://${host}`)) throw new Error("通配符 pattern 匹配了 apex");
				if (!policyMatchesOriginV1(pattern, `https://www.${host}`)) throw new Error("通配符 pattern 没有匹配子域");
			}
			else if (policyOriginV1(pattern) !== pattern) throw new Error("精确 pattern 不是规范 origin");
			return;
		}
		if (input.arm === "lease") {
			const decision = checkBrowserLeaseV1(input.lease, { origin: input.origin, capability: input.capability, now: input.now });
			if (decision.ok === true && !leaseIsUsable(input.lease, input.origin, input.capability, input.now)) throw new Error("越权或过期 lease 被允许");
			if (decision.ok === false) {
				if (decision.kind !== "needs-approval" || typeof decision.reason !== "string" || decision.reason.length === 0) throw new Error("拒绝结果缺少结构化理由");
				if (decision.origin !== (input.origin ?? "")) throw new Error("拒绝结果回显的 origin 与输入不一致");
			}
			return;
		}
		// File arm: whatever lands in the lease directory, the reader must return either a
		// validated lease or undefined. Never a partial object, never a throw that escapes.
		await context.writeLeaseFile(input.text);
		let lease;
		try { lease = await readBrowserLeaseV1(context.relayDir, "tok_1"); }
		catch (error) { throw new Error(`readBrowserLeaseV1 抛出未结构化异常：${error instanceof Error ? error.message : String(error)}`); }
		if (lease === undefined) return;
		if (lease.token !== "tok_1") throw new Error("返回的 lease token 与请求不一致");
		if (!Number.isFinite(lease.expiresAt)) throw new Error("接受了非有限 expiresAt");
		if (!Array.isArray(lease.origins)) throw new Error("返回的 lease 没有 origins");
		for (const entry of lease.origins) {
			if (typeof entry.origin !== "string" || !entry.origin.startsWith("http")) throw new Error("返回的 lease origin 不是 http(s) origin");
			if (!Array.isArray(entry.capabilities)) throw new Error("返回的 lease capability 不是数组");
			for (const capability of entry.capabilities) if (!BROWSER_LEASE_CAPABILITIES_V1.includes(capability)) throw new Error(`返回的 lease 含未知 capability：${String(capability)}`);
		}
	},
};

/** Malformed, vestigial and drifting lease files; the old string-origin format is legal. */
function leaseFileText(rng) {
	if (rng() < 0.25) return pick(rng, ["", "{", "null", "[]", "0", '"lease"', "{\"schemaVersion\":1", "{\"schemaVersion\":1,}", "{\"a\":1}\n{\"b\":2}"]);
	const originEntry = rng() < 0.4
		? pick(rng, ["https://example.test", "https://example.test\x00", 42, null, "file:///x"])
		: { origin: pick(rng, ["https://example.test", "https://example.test"]), capabilities: generateCapabilities(rng) };
	return JSON.stringify({
		schemaVersion: pick(rng, [1, 1, 1, 2, "1", 0]),
		kind: pick(rng, ["rotom-browser-lease", "rotom-browser-lease", "other"]),
		token: pick(rng, ["tok_1", "tok_1", "other", "tok_1\x00"]),
		agentId: "tok_1",
		rootSessionId: pick(rng, ["root_1", "", 42, null]),
		origins: rng() < 0.9 ? Array.from({ length: Math.floor(rng() * 3) }, () => originEntry) : pick(rng, [null, "x", {}, Array.from({ length: 70 }, () => "https://example.test")]),
		allow: rng() < 0.85 ? { devtools: rng() < 0.5, upload: rng() < 0.5, download: rng() < 0.5 } : pick(rng, [null, {}, { devtools: "yes", upload: 1, download: false }]),
		maxTabs: pick(rng, [1, 0, -1, 1.5, Number.MAX_SAFE_INTEGER, "1"]),
		keepTabs: pick(rng, [true, false, "true", 1]),
		expiresAt: pick(rng, [9e15, 0, -1, Number.NaN, null, "9e15", 1.5]),
	});
}

/** Policy decisions are only meaningful on a sanitized policy; build one from patterns. */
export const policyDecisionFuzzTarget = {
	name: "browser-policy/decision",
	seeds: [
		{ blocklist: ["https://example.test"], allowlist: [], origin: "https://example.test", capability: "read" },
		{ blocklist: ["http://localhost:3000"], allowlist: [], origin: "http://localhost:3000", capability: "interact" },
		{ blocklist: [], allowlist: [{ origin: "https://example.test", capabilities: ["read"] }], origin: "https://example.test", capability: "interact" },
		{ blocklist: [], allowlist: [], origin: "http://localhost:3000", capability: "upload" },
		{ blocklist: ["*.example.test"], allowlist: [], origin: "https://example.test", capability: "read" },
		{ blocklist: ["*.example.test"], allowlist: [], origin: "https://www.example.test", capability: "read" },
	],
	generate(rng) {
		const sanitize = (value) => sanitizePolicyPatternV1(value) ?? "https://example.test";
		return {
			blocklist: Array.from({ length: Math.floor(rng() * 3) }, () => sanitize(generateOriginLike(rng))),
			allowlist: Array.from({ length: Math.floor(rng() * 3) }, () => {
				const capabilities = generateCapabilities(rng);
				return { origin: sanitize(generateOriginLike(rng)), capabilities: Array.isArray(capabilities) ? capabilities.filter((capability) => BROWSER_LEASE_CAPABILITIES_V1.includes(capability)) : [] };
			}),
			origin: policyOriginV1(pick(rng, HOSTILE_ORIGINS)) ?? "https://example.test",
			capability: pick(rng, BROWSER_LEASE_CAPABILITIES_V1),
		};
	},
	check(input) {
		const decision = decideBrowserPolicyV1({ blocklist: input.blocklist, allowlist: input.allowlist }, { origin: input.origin, capability: input.capability });
		if (decision.decision !== "allow" && decision.decision !== "deny") throw new Error("decision 不是 allow/deny");
		const blocked = input.blocklist.some((pattern) => policyMatchesOriginV1(pattern, input.origin));
		if (blocked && decision.decision !== "deny") throw new Error("blocklist 命中却未拒绝");
		if (blocked && decision.reason !== "blocklist") throw new Error("blocklist 命中的 reason 不对");
		if (!blocked) {
			const localRead = isLocalOriginV1(input.origin) && (input.capability === "read" || input.capability === "interact");
			const granted = input.allowlist.some((entry) => policyMatchesOriginV1(entry.origin, input.origin) && entry.capabilities.includes(input.capability));
			if (granted && decision.reason !== "allowlist") throw new Error("allowlist 授予了 capability 但 reason 不是 allowlist");
			if (!granted && localRead && decision.reason !== "localhost") throw new Error("localhost 读授权 reason 不对");
		}
	},
};