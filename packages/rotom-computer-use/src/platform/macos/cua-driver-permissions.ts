// Permission-aware selection for the macOS cua-driver backend.
import type { CuaDriverClient, CuaDriverRequestOptions } from "./cua-driver-client.ts";
import { toBoolean, toOptionalString } from "../coerce.ts";

export interface CuaDriverPermissionStatus {
	accessibility: boolean;
	screenRecording: boolean;
	granted: boolean;
	source?: {
		attribution?: string;
		bundleId?: string;
		executable?: string;
		pid?: number;
	};
}

/** Read-only TCC check; `prompt:false` guarantees no system dialogs are raised. */
export async function checkCuaDriverPermissions(
	client: CuaDriverClient,
	options: CuaDriverRequestOptions = {},
): Promise<CuaDriverPermissionStatus> {
	const sc = await client.request<Record<string, unknown>>("check_permissions", { prompt: false }, options);
	const accessibility = toBoolean(sc.accessibility);
	const screenRecording = toBoolean(sc.screen_recording);
	const source = typeof sc.source === "object" && sc.source !== null ? sc.source as Record<string, unknown> : {};
	const pid = Number.isFinite(source.pid) ? Math.trunc(Number(source.pid)) : undefined;
	return {
		accessibility,
		screenRecording,
		granted: accessibility && screenRecording,
		source: {
			attribution: toOptionalString(source.attribution),
			bundleId: toOptionalString(source.bundle_id),
			executable: toOptionalString(source.executable),
			pid,
		},
	};
}

export function cuaDriverPermissionError(status: CuaDriverPermissionStatus, binaryPath: string): Error {
	const missing = [
		status.accessibility ? undefined : "Accessibility",
		status.screenRecording ? undefined : "Screen Recording",
	].filter((name): name is string => Boolean(name));
	const error = new Error(
		`CuaDriver.app is missing macOS ${missing.join(" and ")} permission. ` +
		"Open System Settings → Privacy & Security and grant both toggles to CuaDriver.app, then retry. " +
		`Binary: ${binaryPath}. Set PI_COMPUTER_USE_BACKEND=helper to use the Swift helper instead.`,
	);
	(error as Error & { code?: string }).code = "cua_driver_permissions_missing";
	return error;
}
