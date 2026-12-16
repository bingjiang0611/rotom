// R2: read-only task snapshot and the delivery ledger. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {
	root, resultsRoot, asyncRoot, cleanupFixtures, writeStatus, markActive, readState, assertUnchanged,
	buildTaskSnapshot, TaskSnapshotError, DeliveryLedger, createSessionRevisions,
	createSnapshotRevisionTracker, deliveryAttemptId, deliveryIdFor, readDeliveryRecords, writePrivateAtomicJson,
} from './task-fixtures.mjs';

test.after(cleanupFixtures);

test('snapshot is read-only: a stale running run keeps its status file and reported state', () => {
	const session = randomUUID(), run = writeStatus({session, state: 'running', pid: 999999});
	markActive(run.id);
	const before = readState(run.statusPath);
	const snap = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	assertUnchanged(run.statusPath, before);
	const task = snap.tasks.find((t) => t.runId === run.id);
	assert.ok(task, 'active run is reported');
	assert.equal(task.state, 'running', 'a dead pid is not a terminal inference');
	assert.equal(task.canStop, true, 'authoritative running top-level status is stoppable');
	assert.equal(task.canInspect, true);
	assert.equal(snap.complete, true);
});

test('snapshot revision only advances when the observed scope changes', () => {
	const session = randomUUID(), run = writeStatus({session, state: 'running'});
	markActive(run.id);
	const rev = createSessionRevisions(), snapshotRevisions = createSnapshotRevisionTracker(rev);
	const deps = {sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: (s) => snapshotRevisions.next(session, s)};
	const first = buildTaskSnapshot(deps), second = buildTaskSnapshot(deps);
	assert.equal(second.revision, first.revision, 'unchanged scope keeps the revision');
	run.save({state: 'complete'});
	const third = buildTaskSnapshot(deps);
	assert.ok(third.revision > second.revision, 'changed scope advances the revision');
	assert.equal(third.tasks.find((t) => t.runId === run.id)?.state, 'complete');
});

test('snapshot identity is stable and workflow children carry parentId/childId', () => {
	const session = randomUUID(), startedAt = 1700000000000;
	const parent = writeStatus({session, state: 'running', mode: 'workflow', startedAt, steps: [
		{agent: 'scout', status: 'running', workflowKey: 'wf-scout', description: 'Investigate'},
		{agent: 'writer', status: 'complete', runId: 'child-run-1'},
	]});
	markActive(parent.id);
	const rev = createSessionRevisions(), snapshotRevisions = createSnapshotRevisionTracker(rev);
	const args = {sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: (s) => snapshotRevisions.next(session, s)};
	const first = buildTaskSnapshot(args), second = buildTaskSnapshot(args);
	assert.equal(first.revision, second.revision);
	const row = first.tasks.find((t) => t.runId === parent.id);
	assert.equal(row.kind, 'workflow');
	assert.equal(row.attemptId, deliveryAttemptId(session, parent.id, startedAt));
	assert.equal(row.canStop, false, 'workflow runs are not stoppable in v1');
	const scout = first.tasks.find((t) => t.childId === 'wf-scout');
	assert.ok(scout, 'workflow child is reported');
	assert.equal(scout.kind, 'step');
	assert.equal(scout.parentId, parent.id);
	assert.equal(scout.state, 'running');
	assert.equal(scout.canStop, false);
	assert.equal(scout.canInspect, true);
	const writer = first.tasks.find((t) => t.childId === 'child-run-1');
	assert.equal(writer.runId, 'child-run-1', 'a child with its own run id keeps it');
	assert.equal(writer.parentId, parent.id);
	assert.equal(writer.state, 'complete');
	assert.ok(first.tasks.every((t) => t.runId.length > 0 && t.attemptId.length > 0 && t.label.length > 0 && typeof t.canInspect === 'boolean' && typeof t.canStop === 'boolean'));
});

test('snapshot reports readable terminal states and narrows an explicit id', () => {
	const session = randomUUID(), run = writeStatus({session, state: 'failed', extra: {error: 'fixture failure'}});
	markActive(run.id);
	const snap = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	assert.equal(snap.tasks.find((t) => t.runId === run.id)?.state, 'failed');
	assert.equal(snap.tasks.find((t) => t.runId === run.id)?.canStop, false);
	const other = writeStatus({session, state: 'running'});
	const filtered = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1}, {id: other.id});
	assert.deepEqual(filtered.tasks.map((t) => t.runId), [other.id], 'explicit id narrows the scope');
	assert.throws(() => buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1}, {id: randomUUID()}), (e) => e instanceof TaskSnapshotError && e.code === 'not_found');
});

test('snapshot never leaks another session and ignores unattributable memory jobs', () => {
	const session = randomUUID(), foreign = writeStatus({session: randomUUID(), state: 'running'});
	markActive(foreign.id);
	const own = writeStatus({session, state: 'running'});
	const snap = buildTaskSnapshot({sessionId: session, state: {currentSessionId: session, asyncJobs: new Map([
		['own-mem', {asyncId: 'own-mem', asyncDir: own.dir, status: 'running', startedAt: 1, sessionId: session}],
		['foreign-mem', {asyncId: 'foreign-mem', asyncDir: foreign.dir, status: 'running', startedAt: 1, sessionId: randomUUID()}],
		['legacy', {asyncId: 'legacy', asyncDir: path.join(asyncRoot, 'legacy-missing'), status: 'queued'}],
	])}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	assert.equal(snap.tasks.some((t) => t.runId === foreign.id), false, 'another session is never reported');
	assert.equal(snap.tasks.some((t) => t.runId === 'foreign-mem'), false);
	assert.ok(snap.tasks.some((t) => t.runId === 'own-mem'));
	const legacy = snap.tasks.find((t) => t.runId === 'legacy');
	assert.equal(legacy.canInspect, false, 'missing artifacts disable inspect');
	assert.equal(legacy.canStop, false, 'uncertain capability stays disabled');
});

test('snapshot marks truncation incomplete and keeps an empty scope complete', () => {
	const session = randomUUID();
	const a = writeStatus({session, state: 'running'}), b = writeStatus({session, state: 'queued'});
	markActive(a.id); markActive(b.id);
	const truncated = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1, maxTasks: 1});
	assert.equal(truncated.tasks.length, 1);
	assert.equal(truncated.complete, false);
	fs.writeFileSync(path.join(asyncRoot, '.active-runs', 'broken-marker'), '');
	const withBroken = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	assert.equal(withBroken.complete, false, 'a marker without readable status is missing evidence');
	assert.equal(withBroken.tasks.length, 2);
	fs.rmSync(path.join(asyncRoot, '.active-runs', 'broken-marker'));
	const empty = buildTaskSnapshot({sessionId: randomUUID(), asyncDirRoot: path.join(root, 'no-async'), resultsDir: path.join(root, 'no-results'), revision: () => 1});
	assert.deepEqual(empty.tasks, []);
	assert.equal(empty.complete, true);
});

test('delivery ledger keeps one deterministic id, persists phases and never fabricates acceptance', () => {
	const session = randomUUID(), emitted = [], rev = createSessionRevisions();
	const ledger = new DeliveryLedger({resultsDir: resultsRoot, revisions: rev, emit: (r) => emitted.push(r)});
	const members = [{runId: 'run-a', attemptId: deliveryAttemptId(session, 'run-a', 10)}];
	const pending = ledger.begin(session, members, 'native');
	assert.equal(pending.phase, 'pending');
	assert.equal(pending.deliveryId, deliveryIdFor(session, members));
	assert.equal(pending.nativeTurnId, undefined);
	const accepted = ledger.accept(pending, {owner: 'intercom'});
	assert.equal(accepted.phase, 'accepted');
	assert.equal(accepted.owner, 'intercom');
	assert.ok(accepted.receiptId);
	assert.equal(accepted.nativeTurnId, undefined, 'no turn evidence means no nativeTurnId');
	assert.ok(emitted.some((r) => r.phase === 'accepted'));
	const file = path.join(resultsRoot, 'delivery-ledger', `${encodeURIComponent(session)}.json`);
	const before = readState(file);
	const reread = readDeliveryRecords(resultsRoot, session);
	assertUnchanged(file, before);
	assert.equal(reread.records[0].deliveryId, accepted.deliveryId);
	assert.equal(reread.records[0].receiptId, accepted.receiptId);
	// A record left pending by a previous runtime cannot be proven delivered.
	writePrivateAtomicJson(file, {version: 1, sessionId: session, records: [{...pending, revision: pending.revision + 1}]});
	assert.equal(readDeliveryRecords(resultsRoot, session).records[0].phase, 'unknown');
	// Same members after a restart reuse the delivery id.
	const restarted = new DeliveryLedger({resultsDir: resultsRoot, revisions: createSessionRevisions()});
	assert.equal(restarted.begin(session, members, 'native').deliveryId, pending.deliveryId);
	restarted.close();
	assert.equal(readDeliveryRecords(resultsRoot, session).records[0].phase, 'unknown');
});

test('delivery ledger bounds records and emits only the shared fields', () => {
	const session = randomUUID(), emitted = [], rev = createSessionRevisions();
	const ledger = new DeliveryLedger({resultsDir: resultsRoot, revisions: rev, emit: (r) => emitted.push(r), maxRecords: 2});
	for (const runId of ['r1', 'r2', 'r3']) ledger.begin(session, [{runId, attemptId: deliveryAttemptId(session, runId, 1)}], 'native');
	assert.equal(ledger.list(session).records.length, 2);
	assert.equal(emitted.length, 3);
	for (const record of emitted) {
		assert.deepEqual(Object.keys(record).sort(), ['deliveryId', 'members', 'owner', 'phase', 'revision', 'sessionId']);
		assert.equal(record.sessionId, session);
		assert.ok(Array.isArray(record.members) && record.members.length === 1);
		assert.ok(['pending', 'accepted', 'failed', 'unknown'].includes(record.phase));
		assert.ok(['native', 'intercom', 'none'].includes(record.owner));
	}
});
