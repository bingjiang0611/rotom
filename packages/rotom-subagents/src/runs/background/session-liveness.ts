/**
 * Community session-liveness registry integration (R1).
 *
 * A host that evicts idle Pi sessions (pi-web, Scry Bridge) publishes a
 * versioned process-global registry. An extension registers one provider per
 * active session and answers a synchronous `isActive()` question while it owns
 * work that has not reached its consumer yet: a running/queued async run, a
 * foreground control, an undelivered result file, a notification batch that is
 * still waiting, or a native continuation turn that was promised but has not
 * started.
 *
 * Rotom never installs the registry itself. Without a compatible registry the
 * lease is a no-op and Rotom keeps its normal independent behavior.
 */

export const SESSION_LIVENESS_REGISTRY_KEY = "@agegr/pi-web/session-liveness/v1";
export const SESSION_LIVENESS_PROTOCOL_VERSION = 1;
export const SESSION_LIVENESS_PROVIDER_NAME = "pi-subagents";

/** Default window for a promised native continuation to actually start. */
export const CONTINUATION_PROMISE_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_CONTINUATIONS = 64;

export interface SessionLivenessProvider {
	name: string;
	sessionId: string;
	sessionFile?: string;
	isActive(): boolean;
}

export interface SessionLivenessRegistry {
	version: typeof SESSION_LIVENESS_PROTOCOL_VERSION;
	register(provider: SessionLivenessProvider): () => void;
}

export interface SessionLivenessSession {
	sessionId: string;
	sessionFile?: string;
}

export interface SessionLivenessSignals {
	/** Synchronous, in-memory only. Never scans disk or starts work. */
	isActive(): boolean;
}

export interface SessionLivenessLease {
	/**
	 * Register or replace the lease for one session identity. Calling it again
	 * with the same identity keeps the current registration.
	 */
	update(session: SessionLivenessSession): boolean;
	/** Idempotent. Safe after a failed registration. */
	release(): void;
	readonly registered: boolean;
}

function isCompatibleRegistry(value: unknown): value is SessionLivenessRegistry {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const candidate = value as Partial<SessionLivenessRegistry>;
	return candidate.version === SESSION_LIVENESS_PROTOCOL_VERSION && typeof candidate.register === "function";
}

/**
 * Read the process-global registry without installing or replacing anything.
 * An incompatible value is ignored: Rotom must not overwrite a host's registry.
 */
export function findSessionLivenessRegistry(
	globalObject: Record<PropertyKey, unknown> = globalThis as Record<PropertyKey, unknown>,
): SessionLivenessRegistry | undefined {
	const existing = globalObject[Symbol.for(SESSION_LIVENESS_REGISTRY_KEY)];
	return isCompatibleRegistry(existing) ? existing : undefined;
}

function validIdentity(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value && !value.includes("\0");
}

function normalizeSignals(signals: SessionLivenessSignals): () => boolean {
	return () => {
		try {
			const active: unknown = signals.isActive();
			// The community registry fails safe on a non-boolean answer, but keeping
			// the answer explicit avoids a provider error being logged every probe.
			return typeof active === "boolean" ? active : true;
		} catch {
			// Unknown state preserves the session; eviction is never a repair.
			return true;
		}
	};
}

/**
 * Create a lease for the process-global registry when one is present. The
 * returned lease is inert when no compatible registry exists.
 */
export function createSessionLivenessLease(options: {
	signals: SessionLivenessSignals;
	registry?: SessionLivenessRegistry;
	name?: string;
	onError?: (error: unknown) => void;
}): SessionLivenessLease {
	const resolvedRegistry = options.registry;
	const name = options.name ?? SESSION_LIVENESS_PROVIDER_NAME;
	const isActive = normalizeSignals(options.signals);
	let release: (() => void) | undefined;
	let currentKey: string | undefined;

	const releaseCurrent = () => {
		const previous = release;
		release = undefined;
		currentKey = undefined;
		if (!previous) return;
		try {
			previous();
		} catch (error) {
			options.onError?.(error);
		}
	};

	return {
		get registered() {
			return release !== undefined;
		},
		update(session) {
			const registry = resolvedRegistry ?? findSessionLivenessRegistry();
			if (!registry || !validIdentity(session.sessionId)) {
				releaseCurrent();
				return false;
			}
			const sessionFile = validIdentity(session.sessionFile) ? session.sessionFile : undefined;
			const key = `${session.sessionId}\0${sessionFile ?? ""}`;
			if (release && currentKey === key) return true;
			releaseCurrent();
			let nextRelease: (() => void) | undefined;
			try {
				nextRelease = registry.register({
					name,
					sessionId: session.sessionId,
					...(sessionFile ? { sessionFile } : {}),
					isActive,
				});
			} catch (error) {
				options.onError?.(error);
				return false;
			}
			if (typeof nextRelease !== "function") {
				options.onError?.(new Error("Session liveness registry did not return a release function."));
				return false;
			}
			release = nextRelease;
			currentKey = key;
			return true;
		},
		release: releaseCurrent,
	};
}

export interface ContinuationTracker {
	/** A native turn was promised by an accepted notification. */
	promise(): void;
	/** A native turn started; every queued promise is now the running turn's. */
	started(): void;
	/** True while a promise is younger than the TTL. Memory only. */
	pending(): boolean;
	clear(): void;
}

/**
 * Track "notification accepted, turn not started yet". Pi batches queued
 * messages into the next turn, so one `agent_start` settles all promises.
 * Promises older than the TTL are treated as a definite failure to start and
 * must not keep a session alive forever.
 */
export function createContinuationTracker(options: {
	now?: () => number;
	ttlMs?: number;
} = {}): ContinuationTracker {
	const now = options.now ?? Date.now;
	const ttlMs = options.ttlMs ?? CONTINUATION_PROMISE_TTL_MS;
	let promisedAt: number[] = [];

	const prune = () => {
		const cutoff = now() - ttlMs;
		promisedAt = promisedAt.filter((at) => at > cutoff);
	};

	return {
		promise() {
			prune();
			if (promisedAt.length >= MAX_PENDING_CONTINUATIONS) promisedAt.shift();
			promisedAt.push(now());
		},
		started() {
			promisedAt = [];
		},
		pending() {
			prune();
			return promisedAt.length > 0;
		},
		clear() {
			promisedAt = [];
		},
	};
}
