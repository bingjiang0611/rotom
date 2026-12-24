// Permission-aware activation of the cua-driver backend with clean helper fallback.
import {
	CuaDriverClient,
	type CuaDriverClientOptions,
} from "./cua-driver-client.ts";
import {
	createCuaDriverBackend,
	type CuaDriverBackend,
} from "./cua-driver-backend.ts";
import {
	CUA_DRIVER_EMBEDDED_ENV,
	requestedMacosBackend,
	selectMacosBackendKind,
	type ExecutableProbe,
	type MacosBackendSelection,
} from "./cua-driver-protocol.ts";
import {
	checkCuaDriverPermissions,
	type CuaDriverPermissionStatus,
} from "./cua-driver-permissions.ts";

export type CuaActivationFallbackReason =
	| "configured_helper"
	| "auto_missing_binary"
	| "auto_permission_denied"
	| "auto_start_failed";

export type CuaDriverActivationResult =
	| {
		kind: "cua-driver";
		selection: MacosBackendSelection & { kind: "cua-driver"; binaryPath: string };
		backend: CuaDriverBackend;
		client: CuaDriverClient;
		requested: "auto" | "cua-driver";
		permissions?: CuaDriverPermissionStatus;
	}
	| {
		kind: "helper";
		selection: MacosBackendSelection;
		reason: CuaActivationFallbackReason;
		permissions?: CuaDriverPermissionStatus;
		error?: string;
	};

export interface ActivateCuaDriverOptions {
	env?: NodeJS.ProcessEnv;
	isExecutable?: ExecutableProbe;
	createClient?: (options: CuaDriverClientOptions) => CuaDriverClient;
	onFatal?: (backend: CuaDriverBackend) => void;
	signal?: AbortSignal;
}

export async function activateMacosCuaBackend(options: ActivateCuaDriverOptions = {}): Promise<CuaDriverActivationResult> {
	const env = options.env ?? process.env;
	const requested = requestedMacosBackend(env);
	if (requested === "helper") {
		return { kind: "helper", selection: { kind: "helper", reason: "configured_helper" }, reason: "configured_helper" };
	}
	const selection = await selectMacosBackendKind(env, options.isExecutable);
	if (selection.kind !== "cua-driver" || !selection.binaryPath) {
		return {
			kind: "helper",
			selection,
			reason: selection.reason === "auto_helper_fallback" ? "auto_missing_binary" : "configured_helper",
		};
	}
	const binaryPath = selection.binaryPath;
	let backendRef: CuaDriverBackend | undefined;
	const clientOptions: CuaDriverClientOptions = {
		binaryPath,
		embedded: env[CUA_DRIVER_EMBEDDED_ENV] === "1",
		onFatal: () => {
			if (backendRef) options.onFatal?.(backendRef);
		},
	};
	const client = options.createClient ? options.createClient(clientOptions) : new CuaDriverClient(clientOptions);
	const closeQuietly = async () => {
		try {
			await client.close();
		} catch {
			// Best effort cleanup while falling back or propagating startup errors.
		}
	};
	try {
		await client.start();
		if (requested === "auto") {
			let permissions: CuaDriverPermissionStatus | undefined;
			try {
				permissions = await checkCuaDriverPermissions(client, { signal: options.signal });
			} catch (error) {
				await closeQuietly();
				return {
					kind: "helper",
					selection,
					reason: "auto_start_failed",
					error: error instanceof Error ? error.message : String(error),
				};
			}
			if (!permissions.granted) {
				await closeQuietly();
				return { kind: "helper", selection, reason: "auto_permission_denied", permissions };
			}
			const backend = createCuaDriverBackend(client);
			backendRef = backend;
			return { kind: "cua-driver", selection: { ...selection, kind: "cua-driver", binaryPath }, backend, client, requested, permissions };
		}
		const backend = createCuaDriverBackend(client);
		backendRef = backend;
		return { kind: "cua-driver", selection: { ...selection, kind: "cua-driver", binaryPath }, backend, client, requested };
	} catch (error) {
		await closeQuietly();
		if (requested === "auto") {
			return {
				kind: "helper",
				selection,
				reason: "auto_start_failed",
				error: error instanceof Error ? error.message : String(error),
			};
		}
		throw error;
	}
}
