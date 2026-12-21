import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ensurePermissions, type GuideStep, type PermissionGuide, type PermissionKind, type PermissionStatus } from "../../permissions.ts";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import type { PlatformReadyState } from "../types.ts";
import { HELPER_APP_PATH, macosHelper } from "./helper.ts";
import { assertPlatformArchitecture } from "../architecture.ts";

// System Settings lists the bundle filename, not CFBundleDisplayName, even after the
// helper carries a display name. The panes show this exact name on macOS 27.
const HELPER_LABEL = "pi-computer-use";

const GRANT_INSTRUCTIONS =
	`Grant Accessibility and Screen Recording to ${HELPER_LABEL} in System Settings → Privacy & Security. ` +
	"Screen Recording lets the agent see the window; Accessibility lets it interact with the window.";

const SIGNING_MIGRATION_WARNING =
	"If these permissions were enabled before this install/update, macOS invalidated the old grants because " +
	"pi-computer-use.app was re-signed. Re-enable both toggles for the newly signed helper. " +
	"If a toggle is already on, switch it off and on again.";

const macosPermissionKinds = [
	{ kind: "accessibility" as const, openOption: "Open Accessibility Settings (missing)" },
	{ kind: "screenRecording" as const, openOption: "Open Screen Recording Settings (missing)" },
];

function permissionStatusSummary(status: PermissionStatus): string {
	const lines = [
		`Accessibility: ${status.accessibility ? "granted" : "missing"}`,
		`Screen Recording: ${status.screenRecording ? "granted" : "missing"}`,
	];
	if (status.screenRecordingPreflight && !status.screenRecording) {
		lines.push(
			"(Screen Recording reads granted in the TCC database but a live capture probe failed — " +
			"the grant likely belongs to a different app identity, or the helper needs a restart.)",
		);
	}
	return lines.join("; ");
}

function permissionPrompt(status: PermissionStatus, helperPath: string, hint?: string): string {
	return [
		"pi-computer-use needs macOS permissions for its helper app.",
		permissionStatusSummary(status),
		"",
		`Helper: pi-computer-use.app (${helperPath})`,
		hint,
		"",
		`Important: ${SIGNING_MIGRATION_WARNING}`,
		"",
		`${HELPER_LABEL} is already listed in the pane(s) — enable its toggle, then choose Recheck.`,
	].filter(Boolean).join("\n");
}

function missingPermissionMessage(kinds: PermissionKind[]): string {
	return `Still missing after restart: ${kinds.join(" and ")}. ${SIGNING_MIGRATION_WARNING} Then choose Recheck again.`;
}

async function checkPermissions(signal?: AbortSignal): Promise<PermissionStatus> {
	const result = await macosHelper.command<any>("checkPermissions", {}, { signal });
	const rawSource = result?.source;
	return {
		accessibility: toBoolean(result?.accessibility),
		// Authoritative: the helper's live ScreenCaptureKit probe.
		screenRecording: toBoolean(result?.screenRecordingCapturable),
		// Keep the preflight value separate: disagreement means stale per-process
		// TCC cache or a grant row belonging to another app identity.
		screenRecordingPreflight: toBoolean(result?.screenRecordingPreflight),
		source: rawSource && typeof rawSource === "object"
			? {
				// macOS attributes Accessibility / Screen Recording grants to the
				// responsible process at the top of the launch chain. "helper-app"
				// is the canonical installed app via LaunchServices; "caller" means
				// grants would attach to the launching app instead.
				attribution: rawSource.attribution === "helper-app" ? "helper-app" : "caller",
				pid: Math.trunc(toFiniteNumber(rawSource.pid, 0)) || undefined,
				parentPid: Math.trunc(toFiniteNumber(rawSource.parentPid, 0)) || undefined,
				executablePath: toOptionalString(rawSource.executablePath),
				parentPath: toOptionalString(rawSource.parentPath),
				parentBundleId: toOptionalString(rawSource.parentBundleId),
				os: toOptionalString(rawSource.macOS),
			}
			: undefined,
	};
}

async function registerPermissions(kind: PermissionKind | undefined, signal?: AbortSignal): Promise<void> {
	// Registers the current permission with TCC so pi-computer-use.app is
	// pre-listed in its Settings pane; the user only flips the toggle, no "+"
	// path picking. An undefined kind keeps the old both-at-once registration.
	await macosHelper.command("registerPermissions", kind ? { kind } : {}, { signal, timeoutMs: 15_000 });
}

/**
 * The helper's step panel beside System Settings (`permissionGuide`). It carries
 * kinds and states only; the helper owns every word the panel shows.
 */
function helperGuide(): PermissionGuide {
	const guideId = `first-use-${process.pid}-${Date.now().toString(36)}`;
	return {
		async show(steps: GuideStep[], signal?: AbortSignal) {
			await macosHelper.command("permissionGuide", { action: "show", guideId, steps }, { signal, timeoutMs: 2_000 });
		},
		async hide() {
			await macosHelper.command("permissionGuide", { action: "hide", guideId }, { timeoutMs: 2_000 });
		},
	};
}

export async function ensureMacosReady(
	ctx: ExtensionContext,
	state: PlatformReadyState,
	signal?: AbortSignal,
): Promise<PlatformReadyState> {
	await macosHelper.ensureInstalled(signal);
	if (!(await macosHelper.ensureDaemon(signal))) {
		throw new Error(`pi-computer-use helper app daemon did not start. Helper app: ${HELPER_APP_PATH}`);
	}
	const helperDiagnostics = await macosHelper.ensureProtocol(signal);
	assertPlatformArchitecture("macOS", helperDiagnostics);

	const now = Date.now();
	const cachedStatus = state.permissionStatus;
	const canUseCachedPermissions =
		cachedStatus?.accessibility &&
		cachedStatus.screenRecording &&
		now - state.lastPermissionCheckAt < 2_000;
	if (canUseCachedPermissions) {
		return { ...state, helperDiagnostics };
	}

	let permissionStatus = await checkPermissions(signal);
	let lastPermissionCheckAt = now;

	if (!permissionStatus.accessibility || !permissionStatus.screenRecording) {
		// Attribution "caller" means the helper is not running as the
		// canonical installed app — grants would attach to the wrong identity.
		const attributionHint = permissionStatus.source?.attribution === "caller"
			? `Warning: the helper is not running as the installed pi-computer-use.app (executable: ${permissionStatus.source?.executablePath ?? "unknown"}). Grants made now would attach to the launching app instead. Restart Pi so the canonical helper is used.`
			: undefined;
		permissionStatus = await ensurePermissions(
			ctx,
			{
				kinds: macosPermissionKinds,
				copy: {
					nonInteractiveError: (helperPath) => `pi-computer-use setup requires an interactive session. Start pi in interactive mode. ${GRANT_INSTRUCTIONS}\nHelper path: ${helperPath}`,
					prompt: permissionPrompt,
					incompleteError: (helperPath) => `pi-computer-use setup is incomplete. ${GRANT_INSTRUCTIONS} Helper path: ${helperPath}`,
					readyMessage: "pi-computer-use is ready.",
					stillMissing: missingPermissionMessage,
				},
				checkPermissions: (permissionSignal) => checkPermissions(permissionSignal ?? signal),
				registerPermissions: (kind, permissionSignal) => registerPermissions(kind, permissionSignal ?? signal),
				openPermissionPane: async (kind, permissionSignal) => {
					await macosHelper.command("openPermissionPane", { kind }, { signal: permissionSignal ?? signal });
				},
				restartHelper: (permissionSignal) => macosHelper.restart(permissionSignal ?? signal),
				permissionHint: attributionHint,
				guide: helperGuide(),
			},
			HELPER_APP_PATH,
			signal,
		);
		lastPermissionCheckAt = Date.now();
	}

	return { permissionStatus, lastPermissionCheckAt, helperDiagnostics };
}
