/**
 * Read-only discovery of local Chromium/Electron debug endpoints.
 *
 * Explicit env ports always win (PI_COMPUTER_USE_CDP_PORT / PI_COMPUTER_USE_CDP_PORTS).
 * Otherwise process arguments are scanned briefly for `--remote-debugging-port` so
 * Electron apps such as VS Code/Cursor/Scry get the CDP fast lane without
 * configuration. Only loopback endpoints are ever contacted; candidate ports are
 * validated before `/json/list` is probed.
 */
import { execFileSync } from "node:child_process";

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

/** Parse `--remote-debugging-port=NNNN` from `ps -axww -o pid=,command=` output. */
export function parseCdpPortsFromPsOutput(output: string): string[] {
	const ports: string[] = [];
	for (const match of output.matchAll(/--remote-debugging-port(?:=|\s+)(\d+)\b/g)) {
		if (validPort(match[1])) ports.push(match[1]);
	}
	return [...new Set(ports)];
}

let discoveredPortsCache: { key: string; ports: string[]; at: number } | undefined;
const CDP_DISCOVERY_TTL_MS = 10_000;

export function discoverCdpPorts(env: NodeJS.ProcessEnv = process.env): string[] {
	const configured = configuredCdpPorts(env);
	if (configured.length > 0) return configured;
	if (process.platform !== "darwin" && process.platform !== "linux") return [];
	const key = `${process.platform}|${env.PI_COMPUTER_USE_CDP_DISCOVERY ?? "1"}`;
	if (discoveredPortsCache && discoveredPortsCache.key === key && Date.now() - discoveredPortsCache.at < CDP_DISCOVERY_TTL_MS) {
		return discoveredPortsCache.ports;
	}
	let ports: string[] = [];
	if (env.PI_COMPUTER_USE_CDP_DISCOVERY !== "0") {
		try {
			const output = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", timeout: 1_500, maxBuffer: 4 * 1024 * 1024 });
			ports = parseCdpPortsFromPsOutput(output);
		} catch {
			ports = [];
		}
	}
	discoveredPortsCache = { key, ports, at: Date.now() };
	return ports;
}

export function resetCdpDiscoveryCache(): void {
	discoveredPortsCache = undefined;
}
