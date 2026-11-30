import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { GUARD_MARKER, decideFileAccess, guardExtensionSource, installReplaySandbox, outsideRoots, rebaseBranchPaths, runtimeNetworkEnv, sandboxProfile } from "../src/loop/replay-sandbox.ts";

const made: string[] = [];

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "rotom-sandbox-"));
	made.push(dir);
	return dir;
}

afterEach(() => {
	while (made.length) rmSync(made.pop() as string, { recursive: true, force: true });
});

/** A stand-in for the host: a directory outside every sandbox root. */
function hostFile(): { dir: string; file: string } {
	const dir = scratch();
	const file = join(dir, "host-secret.txt");
	writeFileSync(file, "host content\n");
	return { dir, file };
}

describe("file tools stay inside the replay copy", () => {
	it("refuses an absolute host path for every path tool", () => {
		const base = scratch();
		const host = hostFile();
		for (const tool of ["read", "edit", "write", "grep", "find", "ls"]) {
			const reason = decideFileAccess(tool, { path: host.file }, [base]);
			expect(reason, tool).toContain(GUARD_MARKER);
			expect(reason, tool).toContain(host.file);
		}
	});

	it("allows a path inside the copy", () => {
		const base = scratch();
		mkdirSync(join(base, "src"));
		writeFileSync(join(base, "src", "inside.ts"), "export {};\n");
		expect(decideFileAccess("read", { path: join(base, "src", "inside.ts") }, [base])).toBeUndefined();
		expect(decideFileAccess("write", { path: join(base, "src", "new.ts") }, [base])).toBeUndefined();
	});

	it("refuses a symlink inside the copy that points at the host", () => {
		const base = scratch();
		const host = hostFile();
		symlinkSync(host.file, join(base, "escape.txt"));
		const reason = decideFileAccess("read", { path: join(base, "escape.txt") }, [base]);
		expect(reason).toContain(GUARD_MARKER);
		expect(reason).toContain(host.file);
	});

	it("refuses a relative traversal that resolves outside the copy", () => {
		const base = scratch();
		const host = hostFile();
		expect(decideFileAccess("read", { path: join(base, "..", "..", host.file) }, [base])).toContain(GUARD_MARKER);
	});
});

describe("the generated guard extension", () => {
	it("blocks the same host path the pure decision blocks", async () => {
		const base = scratch();
		const host = hostFile();
		const source = guardExtensionSource([base]);
		const file = join(base, "guard.mjs");
		writeFileSync(file, source);
		const loaded = (await import(pathToFileURL(file).href)) as {
			default: (pi: { on: (event: string, handler: (event: { toolName: string; input: Record<string, unknown> }) => Promise<unknown>) => void }) => void;
		};
		let handler: ((event: { toolName: string; input: Record<string, unknown> }) => Promise<unknown>) | undefined;
		loaded.default({ on: (event, next) => { if (event === "tool_call") handler = next; } });
		expect(handler).toBeDefined();
		const blocked = await handler?.({ toolName: "read", input: { path: host.file } });
		expect(JSON.stringify(blocked)).toContain(GUARD_MARKER);
		const allowed = await handler?.({ toolName: "read", input: { path: join(base, "guard.mjs") } });
		expect(allowed).toBeUndefined();
		// The generated file carries the imported decision, so this also proves the import path works.
		expect(JSON.stringify(await handler?.({ toolName: "write", input: { path: host.file } }))).toContain(GUARD_MARKER);
	});

	it("refuses every path in a list argument", () => {
		const base = scratch();
		const host = hostFile();
		expect(decideFileAccess("read", { paths: [join(base, "ok.txt"), host.file] }, [base])).toContain(host.file);
	});
});

describe("shell commands run under sandbox-exec", () => {
	it("cannot write outside the run directory and can write inside it", async () => {
		const base = scratch();
		const host = hostFile();
		const home = join(base, "home");
		const agent = join(base, "agent");
		mkdirSync(home);
		mkdirSync(agent);
		const installed = await installReplaySandbox({ base, home, agent, workspace: base });
		const shell = join(home, "sandbox-shell");
		expect(readFileSync(join(home, "sandbox.sbpl"), "utf8")).toContain("(deny network*)");
		expect(installed.env.TMPDIR).toBe(join(base, "tmp"));
		const network = runtimeNetworkEnv({ HTTPS_PROXY: "fixture", https_proxy: "fixture", NODE_EXTRA_CA_CERTS: "fixture", NODE_OPTIONS: "excluded" });
		expect(Object.keys(network).sort()).toEqual(["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "https_proxy"]);
		expect(spawnSync(shell, ["-c", 'test -z "$HTTPS_PROXY$https_proxy$NODE_EXTRA_CA_CERTS"'], { env: { HOME: home, ...network } }).status).toBe(0);
		const device = join(agent, "qoder-device-id");
		writeFileSync(device, "fixture-only", { mode: 0o600 });
		expect(spawnSync(shell, ["-c", 'test -z "$PI_CODING_AGENT_DIR" && ! /bin/cat "$1"', "--", device], { env: { HOME: home, PI_CODING_AGENT_DIR: agent } }).status).toBe(0);
		const outside = join(host.dir, "written-by-agent.txt");
		const outsideRun = spawnSync(shell, ["-c", `printf x > ${outside}`], { encoding: "utf8" });
		expect(outsideRun.status).not.toBe(0);
		expect(existsSync(outside)).toBe(false);
		expect(`${outsideRun.stdout}${outsideRun.stderr}`).toMatch(/Operation not permitted/u);
		const inside = join(base, "inside.txt");
		const insideRun = spawnSync(shell, ["-c", `printf inside > ${inside}`], { encoding: "utf8" });
		expect(insideRun.status).toBe(0);
		expect(readFileSync(inside, "utf8")).toBe("inside");
	});

	it("cannot reach the network", async () => {
		const base = scratch();
		const home = join(base, "home");
		const agent = join(base, "agent");
		mkdirSync(home);
		mkdirSync(agent);
		await installReplaySandbox({ base, home, agent, workspace: base });
		const shell = join(home, "sandbox-shell");
		const run = spawnSync(shell, ["-c", `${process.execPath} -e 'fetch("http://example.com").then(r => console.log("code", r.status)).catch(e => console.log("ERR", e.cause?.code ?? e.message))'`], { encoding: "utf8", timeout: 30_000 });
		expect(`${run.stdout}${run.stderr}`).toMatch(/ERR/u);
		expect(run.stdout).not.toMatch(/code 20/u);
	});

	it("points Pi's shell at the wrapper instead of /bin/bash", async () => {
		const base = scratch();
		const home = join(base, "home");
		const agent = join(base, "agent");
		mkdirSync(home);
		mkdirSync(agent);
		await installReplaySandbox({ base, home, agent, workspace: base });
		const settings = JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")) as { shellPath?: string };
		expect(settings.shellPath).toBe(join(home, "sandbox-shell"));
		expect(existsSync(join(agent, "extensions", "replay-isolation.ts"))).toBe(true);
	});

	it("keeps the profile's only writable roots inside the run", () => {
		const base = scratch();
		const profile = sandboxProfile(base);
		const real = realpathSync(base);
		expect(profile).toContain("(deny file-write*)");
		expect(profile).not.toContain(`(subpath "/Users")`);
		expect(profile).toContain(`(subpath "${real}")`);
	});
});

describe("a sandboxed shell can still do the replay's own work", () => {
	it("runs git, a read and a write inside the copy", async () => {
		const base = scratch();
		const home = join(base, "home");
		const agent = join(base, "agent");
		const workspace = join(base, "worktree");
		mkdirSync(home);
		mkdirSync(agent);
		mkdirSync(workspace);
		await installReplaySandbox({ base, home, agent, workspace });
		const shell = join(home, "sandbox-shell");
		const inside = [
			`cd ${workspace}`,
			"git init -q .",
			"printf 'export const answer = 42;\n' > answer.ts",
			"git add answer.ts",
			"git -c user.email=replay@example.invalid -c user.name=replay commit -qm 'replay work'",
			"git log --oneline | wc -l",
			"git status --porcelain | wc -l",
			`${process.execPath} -e 'console.log(require("node:fs").readFileSync("answer.ts","utf8").trim())'`,
		].join(" && ");
		const run = spawnSync(shell, ["-c", inside], { encoding: "utf8", env: { ...process.env, HOME: home, TMPDIR: join(base, "tmp") } });
		expect(run.stderr).not.toMatch(/Operation not permitted/u);
		expect(run.stdout).toContain("export const answer = 42;");
		expect(run.stdout).toContain("1");
	});
});

describe("the host repository stays out of the replay", () => {
	it("rebases whole host path components in the restored branch, in raw and JSON text", () => {
		const host = scratch();
		const workspace = "/run/worktree";
		const lines = [
			JSON.stringify({ type: "session", cwd: host }),
			JSON.stringify({ command: `cd ${host} && ls ${host}/src` }),
			JSON.stringify({ command: `cat ${host}/a.txt\nls ${host}` }),
			JSON.stringify({ command: `ls ${host}-other ${host}x` }),
		];
		const rebased = rebaseBranchPaths(lines, host, workspace);
		expect(JSON.parse(rebased[0] as string).cwd).toBe(workspace);
		expect(JSON.parse(rebased[1] as string).command).toBe(`cd ${workspace} && ls ${workspace}/src`);
		expect(JSON.parse(rebased[2] as string).command).toBe(`cat ${workspace}/a.txt\nls ${workspace}`);
		// A sibling whose name merely starts with the host path is a different directory.
		expect(JSON.parse(rebased[3] as string).command).toBe(`ls ${host}-other ${host}x`);
		const real = realpathSync(host);
		if (real !== host) expect(rebaseBranchPaths([`cd ${real}`], host, workspace)).toEqual([`cd ${workspace}`]);
	});

	it("denies reading the host checkout but keeps its object store readable, in that order", () => {
		const base = scratch();
		const host = scratch();
		const profile = sandboxProfile(base, [], undefined, host);
		const real = realpathSync(host);
		const deny = profile.indexOf(`(deny file-read* (subpath ${JSON.stringify(real)}))`);
		const allow = profile.indexOf(`(allow file-read* (subpath ${JSON.stringify(join(real, ".git", "objects"))}))`);
		expect(deny).toBeGreaterThan(-1);
		expect(allow).toBeGreaterThan(deny);
		// Metadata stays readable so paths through the closed checkout resolve; the checkout and its
		// .git directory are readable as nodes on the way to the object store, never as subtrees.
		expect(profile).toContain(`(allow file-read-metadata (subpath ${JSON.stringify(real)}))`);
		expect(profile.indexOf(`(allow file-read* (literal ${JSON.stringify(join(real, ".git"))}))`)).toBeGreaterThan(deny);
		expect(profile).not.toContain(`(allow file-read* (subpath ${JSON.stringify(real)}))`);
		expect(sandboxProfile(base)).not.toContain(".git/objects");
	});

	it("refuses to install when the run would sit inside the host repository", async () => {
		const host = scratch();
		const base = join(host, "run");
		mkdirSync(join(base, "home"), { recursive: true });
		mkdirSync(join(base, "agent"));
		await expect(installReplaySandbox({ base, home: join(base, "home"), agent: join(base, "agent"), workspace: base, hostRepo: host })).rejects.toThrow(/inside the host repository/u);
	});

	it.skipIf(process.platform !== "darwin")("a sandboxed shell cannot read the host checkout but git in the shared clone still works", async () => {
		const host = scratch();
		const base = scratch();
		const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
		git(host, "init", "-q", ".");
		writeFileSync(join(host, "secret.txt"), "host only\n");
		git(host, "add", "secret.txt");
		git(host, "-c", "user.email=replay@example.invalid", "-c", "user.name=replay", "commit", "-qm", "host commit");
		const workspace = join(base, "worktree");
		expect(spawnSync("git", ["clone", "--shared", "--quiet", host, workspace]).status).toBe(0);
		const home = join(base, "home");
		const agent = join(base, "agent");
		mkdirSync(home);
		mkdirSync(agent);
		await installReplaySandbox({ base, home, agent, workspace, hostRepo: host });
		const shell = join(home, "sandbox-shell");
		const env = { ...process.env, HOME: home, TMPDIR: join(base, "tmp") };
		// A replay's shell starts in the copy, not wherever the test runner happens to be.
		const hostRead = spawnSync(shell, ["-c", `/bin/cat ${join(host, "secret.txt")}`], { encoding: "utf8", env, cwd: workspace });
		expect(hostRead.status).not.toBe(0);
		expect(hostRead.stdout).not.toContain("host only");
		const inside = spawnSync(shell, ["-c", `cd ${workspace} && git log --oneline | wc -l && /bin/cat secret.txt`], { encoding: "utf8", env, cwd: workspace });
		expect(inside.stderr).not.toMatch(/Operation not permitted/u);
		expect(inside.stdout).toContain("host only");
	});
});

describe("the user's home and the host's neighbours stay out of the replay", () => {
	it("closes the home and the host's parent, reopens only the run and Node, and keeps credential denies last", () => {
		const home = scratch();
		const parent = join(home, "workspace");
		const host = join(parent, "repo");
		const base = join(home, ".rotom", "loop", "replay-1");
		mkdirSync(host, { recursive: true });
		mkdirSync(base, { recursive: true });
		const roots = outsideRoots({ base, hostRepo: host, userHome: home, node: process.execPath });
		expect(roots.unreadable).toEqual([home, realpathSync(parent)]);
		expect(roots.readable).toEqual([base]);
		expect(roots.readableFiles).toEqual([realpathSync(process.execPath)]);
		const agent = scratch();
		const profile = sandboxProfile(join(base, "worktree"), [agent], undefined, host, roots);
		const at = (rule: string) => profile.indexOf(rule);
		const denyHome = at(`(deny file-read* (subpath ${JSON.stringify(realpathSync(home))}))`);
		const allowRun = at(`(allow file-read* (subpath ${JSON.stringify(realpathSync(base))}))`);
		const denyCredentials = at(`(deny file-read* (subpath ${JSON.stringify(realpathSync(agent))}))`);
		expect(denyHome).toBeGreaterThan(-1);
		expect(allowRun).toBeGreaterThan(denyHome);
		expect(denyCredentials).toBeGreaterThan(allowRun);
		// The run's ancestors inside the closed home are readable as nodes so its path resolves.
		expect(profile).toContain(`(allow file-read* (literal ${JSON.stringify(realpathSync(join(home, ".rotom")))}))`);
		expect(profile).toContain(`(allow file-read* (literal ${JSON.stringify(realpathSync(home))}))`);
		// A Node installed under the home is reopened as its binary only, not its prefix, which also
		// holds global packages.
		const nodeHome = scratch();
		const nodeBin = join(nodeHome, ".nvm", "node", "bin", "node");
		mkdirSync(dirname(nodeBin), { recursive: true });
		mkdirSync(join(nodeHome, ".nvm", "node", "lib", "node_modules", "global-package"), { recursive: true });
		writeFileSync(nodeBin, "");
		const withNode = sandboxProfile(join(base, "worktree"), [], undefined, host, { ...outsideRoots({ base, hostRepo: host, userHome: nodeHome, node: nodeBin }) });
		expect(withNode).toContain(`(allow file-read* (literal ${JSON.stringify(realpathSync(nodeBin))}))`);
		expect(withNode).toContain(`(allow file-read* (literal ${JSON.stringify(realpathSync(join(nodeHome, ".nvm", "node", "bin")))}))`);
		expect(withNode).not.toContain(`(subpath ${JSON.stringify(realpathSync(join(nodeHome, ".nvm", "node")))})`);
		expect(withNode).not.toContain("node_modules");
		// A host directly under the root would deny the system with its parent, so it is skipped.
		expect(outsideRoots({ base, hostRepo: "/repo", userHome: home, node: process.execPath }).unreadable).toEqual([home]);
	});

	it.skipIf(process.platform !== "darwin")("a sandboxed shell cannot read the home or a sibling checkout but still runs node and git in the copy", async () => {
		const home = scratch();
		const parent = join(home, "workspace");
		const host = join(parent, "repo");
		const sibling = join(parent, "sibling");
		mkdirSync(host, { recursive: true });
		mkdirSync(sibling);
		writeFileSync(join(home, "config.txt"), "home only\n");
		writeFileSync(join(sibling, "notes.txt"), "sibling only\n");
		const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
		git(host, "init", "-q", ".");
		writeFileSync(join(host, "code.txt"), "host code\n");
		git(host, "add", "code.txt");
		git(host, "-c", "user.email=replay@example.invalid", "-c", "user.name=replay", "commit", "-qm", "host commit");
		const base = join(home, ".rotom", "loop", "replay-1");
		const workspace = join(base, "worktree");
		mkdirSync(base, { recursive: true });
		expect(spawnSync("git", ["clone", "--shared", "--quiet", host, workspace]).status).toBe(0);
		const runHome = join(base, "home");
		const agent = scratch();
		mkdirSync(runHome);
		await installReplaySandbox({ base, home: runHome, agent, workspace, hostRepo: host, userHome: home });
		const shell = join(runHome, "sandbox-shell");
		const env = { ...process.env, HOME: runHome, TMPDIR: join(base, "tmp") };
		for (const file of [join(home, "config.txt"), join(sibling, "notes.txt"), join(host, "code.txt")]) {
			const read = spawnSync(shell, ["-c", `/bin/cat ${file}`], { encoding: "utf8", env, cwd: workspace });
			expect(read.status, file).not.toBe(0);
		}
		const inside = spawnSync(shell, ["-c", `cd ${workspace} && git log --oneline | wc -l && /bin/cat code.txt && ${process.execPath} -e 'console.log("node ok")'`], { encoding: "utf8", env, cwd: workspace });
		expect(inside.stderr).not.toMatch(/Operation not permitted/u);
		expect(inside.stdout).toContain("host code");
		expect(inside.stdout).toContain("node ok");
	});
});
