/**
 * Delivery records for the in-process RPC task API (R2).
 *
 * A delivery is one batch of finished async results handed to a consumer
 * (native Pi notification, intercom relay, or nobody). Records carry identity
 * and phase only; they never carry result text. The delivery pipeline writes
 * them; snapshot/inspect reads only parse the file.
 *
 * `deliveryId` is derived from the session and member identities so a repeated
 * recovery of the same batch keeps the same id. `revision` is a per-session
 * monotonic counter shared with task snapshots.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import { encodeIndexSegment } from "./index-segment.ts";

export const SUBAGENT_RPC_DELIVERY_EVENT = "subagents:rpc:v1:delivery";
export const DELIVERY_OWNERS = ["native", "intercom", "none"] as const;
export const DELIVERY_PHASES = ["pending", "accepted", "failed", "unknown"] as const;

export type DeliveryOwner = typeof DELIVERY_OWNERS[number];
export type DeliveryPhase = typeof DELIVERY_PHASES[number];

export interface DeliveryMember {
	runId: string;
	attemptId: string;
}

export interface DeliveryRecord {
	sessionId: string;
	deliveryId: string;
	members: DeliveryMember[];
	owner: DeliveryOwner;
	phase: DeliveryPhase;
	revision: number;
	receiptId?: string;
	nativeTurnId?: string;
}

const LEDGER_DIR = "delivery-ledger";
const LEDGER_VERSION = 1;
const MAX_RECORDS_PER_SESSION = 200;
const MAX_MEMBERS = 32;
const MAX_ID_LENGTH = 256;
const MAX_LEDGER_BYTES = 1024 * 1024;

function digest(parts: readonly string[]): string {
	const hash = createHash("sha256");
	for (const part of parts) hash.update(part).update("\0");
	return hash.digest("hex");
}

function boundedId(value: string, maxLength = MAX_ID_LENGTH): string {
	return value.length > maxLength ? value.slice(0, maxLength) : value;
}

/** A runner spans queue, status and delivery. Preserve time-derived identities for old artifacts. */
export function deliveryAttemptId(sessionId: string, runId: string, launchedAt?: number, runnerProcessInstanceId?: unknown): string {
	const launch = typeof runnerProcessInstanceId === "string" && runnerProcessInstanceId.length > 0
		? `runner:${runnerProcessInstanceId}`
		: typeof launchedAt === "number" && Number.isFinite(launchedAt) ? `t:${Math.trunc(launchedAt)}` : "t:unknown";
	return `attempt-${digest([sessionId, runId, launch]).slice(0, 24)}`;
}

/** Deterministic batch identity: the same members and session yield the same id. */
export function deliveryIdFor(sessionId: string, members: readonly DeliveryMember[]): string {
	const identity = members
		.map((member) => `${member.runId}\0${member.attemptId}`)
		.sort()
		.join("\0");
	return `delivery-${digest([sessionId, identity]).slice(0, 24)}`;
}

export function normalizeDeliveryMembers(members: readonly DeliveryMember[]): DeliveryMember[] {
	const seen = new Set<string>();
	const normalized: DeliveryMember[] = [];
	for (const member of members) {
		if (typeof member?.runId !== "string" || member.runId.length === 0) continue;
		if (typeof member.attemptId !== "string" || member.attemptId.length === 0) continue;
		const runId = boundedId(member.runId);
		const attemptId = boundedId(member.attemptId);
		const key = `${runId}\0${attemptId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		normalized.push({ runId, attemptId });
		if (normalized.length >= MAX_MEMBERS) break;
	}
	return normalized;
}

function isOwner(value: unknown): value is DeliveryOwner {
	return typeof value === "string" && (DELIVERY_OWNERS as readonly string[]).includes(value);
}

function isPhase(value: unknown): value is DeliveryPhase {
	return typeof value === "string" && (DELIVERY_PHASES as readonly string[]).includes(value);
}

function validId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH && value.trim() === value && !value.includes("\0");
}

function parseRecord(value: unknown, sessionId: string): DeliveryRecord | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Partial<DeliveryRecord>;
	if (record.sessionId !== sessionId) return undefined;
	if (!validId(record.deliveryId) || !validId(record.sessionId)) return undefined;
	if (!Array.isArray(record.members) || record.members.length === 0) return undefined;
	const members = normalizeDeliveryMembers(record.members as DeliveryMember[]);
	if (members.length !== record.members.length) return undefined;
	if (!isOwner(record.owner) || !isPhase(record.phase)) return undefined;
	if (typeof record.revision !== "number" || !Number.isSafeInteger(record.revision) || record.revision < 0) return undefined;
	if (record.receiptId !== undefined && !validId(record.receiptId)) return undefined;
	if (record.nativeTurnId !== undefined && !validId(record.nativeTurnId)) return undefined;
	return {
		sessionId,
		deliveryId: record.deliveryId,
		members,
		owner: record.owner,
		phase: record.phase,
		revision: record.revision,
		...(record.receiptId !== undefined ? { receiptId: record.receiptId } : {}),
		...(record.nativeTurnId !== undefined ? { nativeTurnId: record.nativeTurnId } : {}),
	};
}

function ledgerFile(resultsDir: string, sessionId: string): string {
	return path.join(resultsDir, LEDGER_DIR, `${encodeIndexSegment(sessionId)}.json`);
}

function isRegularFile(filePath: string): boolean {
	try {
		const stat = fs.lstatSync(filePath);
		return stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_LEDGER_BYTES;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/**
 * Read persisted delivery records without repairing, pruning or rewriting.
 * `pending` records from an earlier runtime become `unknown`: this process
 * cannot prove whether that batch reached its consumer.
 */
export function readDeliveryRecords(
	resultsDir: string,
	sessionId: string,
	limit = MAX_RECORDS_PER_SESSION,
): { records: DeliveryRecord[]; complete: boolean } {
	const file = ledgerFile(resultsDir, sessionId);
	if (!isRegularFile(file)) return { records: [], complete: true };
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return { records: [], complete: false };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { records: [], complete: false };
	const payload = parsed as { version?: unknown; sessionId?: unknown; records?: unknown };
	if (payload.version !== LEDGER_VERSION || payload.sessionId !== sessionId || !Array.isArray(payload.records)) {
		return { records: [], complete: false };
	}
	const folded = new Map<string, DeliveryRecord>();
	for (const raw of payload.records) {
		const record = parseRecord(raw, sessionId);
		if (!record) continue;
		const previous = folded.get(record.deliveryId);
		if (!previous || record.revision >= previous.revision) folded.set(record.deliveryId, record);
	}
	const ordered = [...folded.values()]
		.map((record) => record.phase === "pending" ? { ...record, phase: "unknown" as const } : record)
		.sort((a, b) => b.revision - a.revision);
	const bounded = Math.max(1, Math.min(MAX_RECORDS_PER_SESSION, Math.trunc(limit)));
	return { records: ordered.slice(0, bounded), complete: ordered.length <= bounded };
}

/** Per-session monotonic revision shared by snapshots and delivery records. */
export interface SessionRevisions {
	observe(sessionId: string, revision: number): void;
	next(sessionId: string): number;
	current(sessionId: string): number;
}

export function createSessionRevisions(): SessionRevisions {
	const revisions = new Map<string, number>();
	return {
		observe(sessionId, revision) {
			if (revision > (revisions.get(sessionId) ?? 0)) revisions.set(sessionId, revision);
		},
		next(sessionId) {
			const next = (revisions.get(sessionId) ?? 0) + 1;
			revisions.set(sessionId, next);
			return next;
		},
		current(sessionId) {
			return revisions.get(sessionId) ?? 0;
		},
	};
}

/**
 * Advance a session revision only when the observed snapshot scope changed.
 * The same signature keeps the current revision, so clients can use it to
 * detect staleness instead of interpreting it as a change counter.
 */
export interface SnapshotRevisionTracker {
	next(sessionId: string, signature: string): number;
}

export function createSnapshotRevisionTracker(revisions: SessionRevisions): SnapshotRevisionTracker {
	const signatures = new Map<string, string>();
	return {
		next(sessionId, signature) {
			if (signatures.get(sessionId) === signature) return revisions.current(sessionId);
			signatures.set(sessionId, signature);
			return revisions.next(sessionId);
		},
	};
}

export interface DeliveryLedgerOptions {
	resultsDir: string;
	revisions: SessionRevisions;
	now?: () => number;
	emit?: (record: DeliveryRecord) => void;
	maxRecords?: number;
	onError?: (error: unknown) => void;
}

/**
 * Write-side delivery ledger. The constructor loads existing records lazily per
 * session; every transition rewrites that session's bounded file atomically.
 */
export class DeliveryLedger {
	private readonly resultsDir: string;
	private readonly revisions: SessionRevisions;
	private readonly now: () => number;
	private readonly emit?: (record: DeliveryRecord) => void;
	private readonly maxRecords: number;
	private readonly onError?: (error: unknown) => void;
	private readonly sessions = new Map<string, Map<string, DeliveryRecord>>();
	private closed = false;

	constructor(options: DeliveryLedgerOptions) {
		this.resultsDir = options.resultsDir;
		this.revisions = options.revisions;
		this.now = options.now ?? Date.now;
		this.emit = options.emit;
		this.maxRecords = Math.max(1, Math.min(MAX_RECORDS_PER_SESSION, options.maxRecords ?? MAX_RECORDS_PER_SESSION));
		this.onError = options.onError;
	}

	private recordsFor(sessionId: string): Map<string, DeliveryRecord> {
		let records = this.sessions.get(sessionId);
		if (records) return records;
		records = new Map();
		const loaded = readDeliveryRecords(this.resultsDir, sessionId, this.maxRecords);
		// Records are newest first. Hydrate the shared clock before a snapshot or
		// the first new record can sort behind receipts from the previous process.
		const [newest] = loaded.records;
		if (newest) this.revisions.observe(sessionId, newest.revision);
		for (const record of loaded.records) records.set(record.deliveryId, record);
		this.sessions.set(sessionId, records);
		return records;
	}

	private nextRevision(sessionId: string): number {
		this.recordsFor(sessionId);
		return this.revisions.next(sessionId);
	}

	private persist(sessionId: string): void {
		const records = this.recordsFor(sessionId);
		while (records.size > this.maxRecords) {
			let oldestId: string | undefined;
			let oldestRevision = Number.POSITIVE_INFINITY;
			for (const [id, record] of records) {
				if (record.revision < oldestRevision) {
					oldestRevision = record.revision;
					oldestId = id;
				}
			}
			if (!oldestId) break;
			records.delete(oldestId);
		}
		const payload = {
			version: LEDGER_VERSION,
			sessionId,
			records: [...records.values()].sort((a, b) => a.revision - b.revision),
		};
		try {
			writePrivateAtomicJson(ledgerFile(this.resultsDir, sessionId), payload);
		} catch (error) {
			this.onError?.(error);
		}
	}

	private transition(record: DeliveryRecord): DeliveryRecord {
		const records = this.recordsFor(record.sessionId);
		const previous = records.get(record.deliveryId);
		records.set(record.deliveryId, record);
		if (!previous || previous.phase !== record.phase || previous.revision !== record.revision) this.persist(record.sessionId);
		try {
			this.emit?.(record);
		} catch (error) {
			this.onError?.(error);
		}
		return record;
	}

	/** Start (or retry) one delivery batch. Same members reuse the delivery id. */
	begin(sessionId: string, members: readonly DeliveryMember[], owner: DeliveryOwner): DeliveryRecord {
		const normalized = normalizeDeliveryMembers(members);
		const revision = this.nextRevision(sessionId);
		return this.transition({
			sessionId,
			deliveryId: deliveryIdFor(sessionId, normalized),
			members: normalized,
			owner,
			phase: "pending",
			revision,
		});
	}

	/**
	 * Record consumer acceptance. `receiptId` is this runtime's opaque proof of
	 * acceptance; `nativeTurnId` is only set when a host actually reports one.
	 */
	accept(
		record: DeliveryRecord,
		options: { owner?: DeliveryOwner; receiptId?: string; nativeTurnId?: string } = {},
	): DeliveryRecord {
		const revision = this.nextRevision(record.sessionId);
		const receiptId = options.receiptId
			? boundedId(options.receiptId)
			: `receipt-${digest([record.deliveryId, String(revision), String(this.now())]).slice(0, 20)}`;
		return this.transition({
			...record,
			owner: options.owner ?? record.owner,
			phase: "accepted",
			revision,
			receiptId,
			...(options.nativeTurnId ? { nativeTurnId: boundedId(options.nativeTurnId) } : {}),
		});
	}

	/** Record a definite failure or an unknowable outcome. */
	fail(record: DeliveryRecord, phase: "failed" | "unknown", options: { owner?: DeliveryOwner } = {}): DeliveryRecord {
		const revision = this.nextRevision(record.sessionId);
		return this.transition({
			...record,
			owner: options.owner ?? record.owner,
			phase,
			revision,
		});
	}

	/**
	 * A result file already carries native delivery evidence (for example
	 * `notificationDeliveredAt` after a restart). Record acceptance without
	 * sending anything or claiming a turn.
	 */
	acceptExisting(sessionId: string, members: readonly DeliveryMember[], owner: DeliveryOwner): DeliveryRecord | undefined {
		const normalized = normalizeDeliveryMembers(members);
		if (normalized.length === 0) return undefined;
		const deliveryId = deliveryIdFor(sessionId, normalized);
		const records = this.recordsFor(sessionId);
		const previous = records.get(deliveryId);
		if (previous?.phase === "accepted") return previous;
		return this.accept({ sessionId, deliveryId, members: normalized, owner, phase: "pending", revision: 0 });
	}

	pendingCount(sessionId: string): number {
		let count = 0;
		for (const record of this.recordsFor(sessionId).values()) {
			if (record.phase === "pending") count += 1;
		}
		return count;
	}

	list(sessionId: string, limit = this.maxRecords): { records: DeliveryRecord[]; complete: boolean } {
		const records = [...this.recordsFor(sessionId).values()]
			.sort((a, b) => b.revision - a.revision);
		const bounded = Math.max(1, Math.min(this.maxRecords, Math.trunc(limit)));
		return { records: records.slice(0, bounded), complete: records.length <= bounded };
	}

	/**
	 * Shutdown: a pending record cannot be proven delivered by this runtime any
	 * more. Mark it unknown so the next runtime re-reads the result file instead
	 * of trusting a stale pending flag.
	 */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const [sessionId, records] of this.sessions) {
			for (const record of [...records.values()]) {
				if (record.phase !== "pending") continue;
				this.transition({ ...record, phase: "unknown", revision: this.nextRevision(sessionId) });
			}
		}
	}
}
