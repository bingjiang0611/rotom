/**
 * Read-only discovery of local Chromium/Electron debug endpoints.
 *
 * Explicit env ports always win (PI_COMPUTER_USE_CDP_PORT / PI_COMPUTER_USE_CDP_PORTS).
 * Otherwise process arguments are scanned briefly for `--remote-debugging-port` so
 * Electron apps such as VS Code/Cursor/Scry get the CDP fast lane without
 * configuration. Discovery preserves the owning `(pid, port)` pair and the
 * process table so callers can restrict a CDP connection to the requested app's
 * process tree. Only loopback endpoints are ever contacted.
 */
import { execFile } from "node:child_process";

function validPort(value: string): boolean {
	if (!/^\d+$/.test(value)) return false;
	const port = Number(value);
	return Number.isInteger(port) && port > 0 && port <= 65535;
}

/** Configured ports from PI_COMPUTER_USE_CDP_PORT and PI_COMPUTER_USE_CDP_PORTS. */
export function configuredCdpPorts(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = [env.PI_COMPUTER_USE_CDP_PORT ?? "", ...(env.PI_COMPUTER_USE_CDP_PORTS ?? "").split(",")]
		.map((value) => value.trim())
		.filter(validPort);
	return [...new Set(raw)];
}

export interface CdpDiscoveryCandidate {
	/** Owning process when discovered from `ps`; undefined for explicit configured ports. */
	pid?: number;
	ppid?: number;
	port: string;
}

export interface CdpDiscoverySnapshot {
	candidates: CdpDiscoveryCandidate[];
	/** Child pid -> parent pid, for matching a target's process tree. */
	processParents: Map<number, number>;
}

/**
 * Parse `ps -axww -o pid=,ppid=,command=` (or the older `pid=,command=` form)
 * into debug-port candidates plus the parent map for the full process list.
 */
export function parseCdpDiscoveryFromPsOutput(output: string): CdpDiscoverySnapshot {
	const candidates: CdpDiscoveryCandidate[] = [];
	const processParents = new Map<number, number>();
	for (const line of output.split("\n")) {
		const match = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		let rest = match[2];
		let ppid: number | undefined;
		const parentMatch = /^(\d+)\s+(.*)$/.exec(rest);
		if (parentMatch) {
			ppid = Number(parentMatch[1]);
			rest = parentMatch[2];
			processParents.set(pid, ppid);
		}
		for (const portMatch of rest.matchAll(/--remote-debugging-port(?:=|\s+)(\d+)\b/g)) {
			if (!validPort(portMatch[1])) continue;
			candidates.push({ pid, ...(ppid !== undefined ? { ppid } : {}), port: portMatch[1] });
		}
	}
	return { candidates, processParents };
}

export function parseCdpCandidatesFromPsOutput(output: string): CdpDiscoveryCandidate[] {
	return parseCdpDiscoveryFromPsOutput(output).candidates;
}

/** Back-compatible port-only view of process-argument discovery. */
export function parseCdpPortsFromPsOutput(output: string): string[] {
	return [...new Set(parseCdpCandidatesFromPsOutput(output).map((candidate) => candidate.port))];
}

function isSameOrDescendant(pid: number, ancestor: number, parents: Map<number, number>): boolean {
	if (pid === ancestor) return true;
	const seen = new Set<number>([pid]);
	let current = parents.get(pid);
	while (current !== undefined && !seen.has(current)) {
		if (current === ancestor) return true;
		seen.add(current);
		current = parents.get(current);
	}
	return false;
}

/**
 * Ports allowed for one target process: explicit configured ports (no pid) plus
 * discovered ports whose owning process is the target or one of its descendants.
 */
export function cdpPortsForProcessTree(snapshot: CdpDiscoverySnapshot, targetPid?: number): string[] {
	const ports: string[] = [];
	for (const candidate of snapshot.candidates) {
		if (candidate.pid === undefined) {
			ports.push(candidate.port);
			continue;
		}
		if (targetPid === undefined) continue;
		if (
			isSameOrDescendant(candidate.pid, targetPid, snapshot.processParents) ||
			isSameOrDescendant(targetPid, candidate.pid, snapshot.processParents)
		) {
			ports.push(candidate.port);
		}
	}
	return [...new Set(ports)];
}

let discoveredSnapshotCache: { key: string; snapshot: Promise<CdpDiscoverySnapshot>; at: number } | undefined;
const CDP_DISCOVERY_TTL_MS = 10_000;

function configuredSnapshot(ports: string[]): CdpDiscoverySnapshot {
	return {
		candidates: ports.map((port) => ({ port })),
		processParents: new Map(),
	};
}

export async function discoverCdp(env: NodeJS.ProcessEnv = process.env): Promise<CdpDiscoverySnapshot> {
	const configured = configuredCdpPorts(env);
	if (configured.length > 0) return configuredSnapshot(configured);
	if (process.platform !== "darwin" && process.platform !== "linux") {
		return { candidates: [], processParents: new Map() };
	}
	const key = `${process.platform}|${env.PI_COMPUTER_USE_CDP_DISCOVERY ?? "1"}`;
	if (discoveredSnapshotCache && discoveredSnapshotCache.key === key && Date.now() - discoveredSnapshotCache.at < CDP_DISCOVERY_TTL_MS) {
		return await discoveredSnapshotCache.snapshot;
	}
	const snapshotPromise = (async (): Promise<CdpDiscoverySnapshot> => {
		if (env.PI_COMPUTER_USE_CDP_DISCOVERY === "0") {
			return { candidates: [], processParents: new Map() };
		}
		try {
			const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
				execFile(
					"ps",
					["-axww", "-o", "pid=,ppid=,command="],
					{ encoding: "utf8", timeout: 1_500, maxBuffer: 4 * 1024 * 1024 },
					(error, stdout) => {
						if (error) reject(error);
						else resolve({ stdout: String(stdout ?? "") });
					},
				);
			});
			return parseCdpDiscoveryFromPsOutput(stdout);
		} catch {
			return { candidates: [], processParents: new Map() };
		}
	})();
	discoveredSnapshotCache = { key, snapshot: snapshotPromise, at: Date.now() };
	try {
		return await snapshotPromise;
	} catch {
		return { candidates: [], processParents: new Map() };
	}
}

export async function discoverCdpCandidates(env: NodeJS.ProcessEnv = process.env): Promise<CdpDiscoveryCandidate[]> {
	return (await discoverCdp(env)).candidates;
}

export async function discoverCdpPorts(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
	return [...new Set((await discoverCdpCandidates(env)).map((candidate) => candidate.port))];
}

export function resetCdpDiscoveryCache(): void {
	discoveredSnapshotCache = undefined;
}
