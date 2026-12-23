import { randomUUID } from "node:crypto";
import type { ActionIntent } from "./broker/protocol.ts";

export interface StoredState<T> {
	stateId: string;
	resourceKey: string;
	/** Undefined for state restored across processes until synced from the broker. */
	epoch?: number;
	value: T;
}

export class StaleResourceStateError extends Error {
	readonly resourceKey: string;
	readonly expectedEpoch: number;
	readonly actualEpoch: number;

	constructor(resourceKey: string, expectedEpoch: number, actualEpoch: number) {
		super(`State is stale for ${resourceKey}: expected epoch ${expectedEpoch}, current epoch ${actualEpoch}.`);
		this.name = "StaleResourceStateError";
		this.resourceKey = resourceKey;
		this.expectedEpoch = expectedEpoch;
		this.actualEpoch = actualEpoch;
	}
}

/** Bounded insertion-ordered store for immutable agent-facing observations. */
export class StateStore<T> {
	private readonly records = new Map<string, StoredState<T>>();
	private readonly limit: number;

	constructor(limit = 128) {
		this.limit = limit;
	}

	create(resourceKey: string, epoch: number | undefined, value: T): StoredState<T> {
		const record = { stateId: randomUUID(), resourceKey, epoch, value };
		this.set(record);
		return record;
	}

	set(record: StoredState<T>): void {
		this.records.delete(record.stateId);
		this.records.set(record.stateId, record);
		while (this.records.size > this.limit) {
			const oldest = this.records.keys().next().value as string | undefined;
			if (!oldest) break;
			this.records.delete(oldest);
		}
	}

	get(stateId: string): StoredState<T> | undefined {
		return this.records.get(stateId);
	}

	clear(): void {
		this.records.clear();
	}

	get size(): number {
		return this.records.size;
	}
}

interface ResourceRecord {
	epoch: number;
	tail: Promise<void>;
}

/** Write authority granted by the Desktop Broker for one resource. */
export interface LeaseGrant {
	leaseId: string;
	epoch: number;
	/** Helper-checkable proof of this lease; absent without a broker. */
	token?: string;
}

export interface LeaseAcquireRequest {
	resourceKey: string;
	/** Observation epoch the caller acts on; omitted when it has no state to invalidate. */
	baseEpoch?: number;
	action?: ActionIntent;
	app?: { appName?: string; bundleId?: string };
}

/**
 * Broker arbitration seam.
 *
 * `ResourceScheduler` only needs these four operations, which keeps the write
 * path testable with a fake broker and keeps the socket protocol out of the
 * scheduler.
 */
export interface LeaseBroker {
	acquire(request: LeaseAcquireRequest): Promise<LeaseGrant>;
	release(leaseId: string): Promise<void>;
	/** Broker-authoritative epoch of a resource; refreshes the scheduler's cache. */
	refreshEpoch(resourceKey: string): Promise<number>;
	holderOf(resourceKey: string): { agentId: string; remainingMs: number } | undefined;
}

/** A write that the broker refused for a reason the caller must report, not retry blindly. */
export class LeaseUnavailableError extends Error {
	readonly code:
		| "resource_busy"
		| "denied"
		| "approval_unavailable"
		| "approval_denied"
		| "stopped_by_user"
		| "paused_interfered"
		| "preempted_by_user"
		| "takeover_conditions"
		| "broker_unavailable";
	readonly holder?: { agentId: string; remainingMs: number; expiresAt?: number; leaseId?: string };
	readonly detail?: string;

	constructor(
		code: LeaseUnavailableError["code"],
		message: string,
		options: { holder?: { agentId: string; remainingMs: number; expiresAt?: number; leaseId?: string }; detail?: string } = {},
	) {
		super(message);
		this.name = "LeaseUnavailableError";
		this.code = code;
		this.holder = options.holder;
		this.detail = options.detail;
	}
}

/**
 * Orders live operations per physical resource while allowing unrelated
 * resources to overlap. Cached state queries bypass this scheduler entirely.
 *
 * With a broker attached, every write first obtains that agent's write lease and
 * the broker's global epoch for the resource, so two Pi processes cannot both
 * believe their observation is current. Without one, the scheduler keeps the
 * original per-process behavior.
 */
export class ResourceScheduler {
	private readonly resources = new Map<string, ResourceRecord>();
	private readonly brokerEpochs = new Map<string, number>();
	private broker: LeaseBroker | undefined;
	private closed = false;

	constructor(broker?: LeaseBroker) {
		this.broker = broker;
	}

	setBroker(broker: LeaseBroker | undefined): void {
		this.broker = broker;
		this.brokerEpochs.clear();
	}

	/** Last epoch known for a resource: broker cache when present, else local. */
	epoch(resourceKey: string): number {
		return Math.max(this.brokerEpochs.get(resourceKey) ?? 0, this.resource(resourceKey).epoch);
	}

	/** Refresh the epoch from the broker (read-only); local epoch when absent. */
	async syncEpoch(resourceKey: string): Promise<number> {
		if (!this.broker) return this.epoch(resourceKey);
		const epoch = await this.broker.refreshEpoch(resourceKey);
		this.brokerEpochs.set(resourceKey, epoch);
		return Math.max(epoch, this.resource(resourceKey).epoch);
	}

	holderOf(resourceKey: string): { agentId: string; remainingMs: number } | undefined {
		return this.broker?.holderOf(resourceKey);
	}

	restoreEpoch(resourceKey: string, epoch: number): void {
		const record = this.resource(resourceKey);
		record.epoch = Math.max(record.epoch, Math.max(0, Math.trunc(epoch)));
	}

	async read<T>(resourceKey: string, work: (epoch: number) => Promise<T>): Promise<{ value: T; epoch: number }> {
		return await this.enqueue(resourceKey, async (record) => ({ value: await work(record.epoch), epoch: record.epoch }));
	}

	async readAt<T>(resourceKey: string, expectedEpoch: number, work: (epoch: number) => Promise<T>): Promise<{ value: T; epoch: number }> {
		return await this.enqueue(resourceKey, async (record) => {
			if (record.epoch !== expectedEpoch) throw new StaleResourceStateError(resourceKey, expectedEpoch, record.epoch);
			return { value: await work(record.epoch), epoch: record.epoch };
		});
	}

	async write<T>(
		resourceKey: string,
		baseEpoch: number,
		work: (nextEpoch: number, grant: LeaseGrant) => Promise<T>,
		leaseContext?: Omit<LeaseAcquireRequest, "resourceKey" | "baseEpoch">,
	): Promise<{ value: T; epoch: number }> {
		return await this.enqueue(resourceKey, async (record) => {
			if (this.broker) {
				// The broker is the single source of truth for a resource's epoch, so the
				// local mirror must not reject a write the broker would accept.
				const grant = await this.broker.acquire({ resourceKey, baseEpoch, ...leaseContext });
				this.brokerEpochs.set(resourceKey, grant.epoch);
				record.epoch = grant.epoch;
				return { value: await work(grant.epoch, grant), epoch: grant.epoch };
			}
			if (record.epoch !== baseEpoch) throw new StaleResourceStateError(resourceKey, baseEpoch, record.epoch);
			const nextEpoch = record.epoch + 1;
			// Invalidate the base state before dispatch. If native execution becomes
			// uncertain or throws after a partial effect, later writes still fail safe.
			record.epoch = nextEpoch;
			return { value: await work(nextEpoch, { leaseId: "", epoch: nextEpoch }), epoch: nextEpoch };
		});
	}


	async drain(): Promise<void> {
		await Promise.all([...this.resources.values()].map((record) => record.tail.catch(() => undefined)));
	}

	async close(): Promise<void> {
		this.closed = true;
		await this.drain();
		this.resources.clear();
	}

	private resource(resourceKey: string): ResourceRecord {
		let record = this.resources.get(resourceKey);
		if (!record) {
			record = { epoch: 0, tail: Promise.resolve() };
			this.resources.set(resourceKey, record);
		}
		return record;
	}

	private async enqueue<T>(resourceKey: string, work: (record: ResourceRecord) => Promise<T>): Promise<T> {
		if (this.closed) throw new Error("Computer-use session is shutting down.");
		const record = this.resource(resourceKey);
		const previous = record.tail;
		let release!: () => void;
		const next = new Promise<void>((resolve) => { release = resolve; });
		record.tail = previous.catch(() => undefined).then(() => next);
		await previous.catch(() => undefined);
		try {
			return await work(record);
		} finally {
			release();
		}
	}
}
