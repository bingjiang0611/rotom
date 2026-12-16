// R1–R3 verification replay: a sanitized real Scry+Pi sequence and the artifact
// phases it produced. Every fixture is synthetic except the timestamps and run
// ids captured in `fixtures/real-lifecycle-events.json` (task text removed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
	asyncRoot, resultsRoot, cleanupFixtures, writeStatus, markActive, buildTaskSnapshot,
	updateActiveRunIndex, readRecentTerminalRunIndex, DeliveryLedger, createSessionRevisions,
	deliveryAttemptId, createContinuationTracker,
} from './task-fixtures.mjs';

test.after(cleanupFixtures);

const real = JSON.parse(fs.readFileSync(new URL('./fixtures/real-lifecycle-events.json', import.meta.url), 'utf8'));

test('captured sessions: every notification is followed by a real parent reply', () => {
	assert.ok(real.runs.length >= 8);
	for (const row of real.runs) {
		assert.equal(row.exitCode, 0, row.runId);
		const launch = Date.parse(row.launchedAt), notify = Date.parse(row.notifiedAt), reply = Date.parse(row.repliedAt);
		assert.ok(launch < notify, `notification after launch for ${row.runId}`);
		assert.ok(notify < reply, `parent reply after notification for ${row.runId}`);
		assert.ok(notify - launch >= 10_000, `the worker really ran before notifying (${row.runId})`);
		assert.ok(reply - notify <= 5_000, `the native continuation starts promptly (${row.runId})`);
	}
});

test('running leaves the active scope; the run id keeps the terminal row', () => {
	const row0 = real.runs[0];
	const session = 'sess-lifecycle-replay';
	const startedAt = Date.parse(row0.launchedAt) + 1_000;
	const run = writeStatus({id: row0.runId, session, state: 'running', startedAt});
	markActive(run.id);

	const live = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	const liveTask = live.tasks.find((t) => t.runId === run.id);
	assert.ok(liveTask, 'a running async launch is listed');
	assert.equal(liveTask.state, 'running');
	assert.equal(liveTask.canStop, true);
	assert.equal(liveTask.canInspect, true);

	const endedAt = Date.parse(row0.notifiedAt);
	run.save({state: 'complete', endedAt});
	updateActiveRunIndex(run.dir, 'complete');
	assert.equal(fs.existsSync(path.join(asyncRoot, '.active-runs', run.id)), false, 'the active marker is released at terminal');
	assert.ok(readRecentTerminalRunIndex(asyncRoot, {sessionId: session}).includes(run.id), 'a bounded terminal record remains');

	const after = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 2});
	assert.equal(after.tasks.some((t) => t.runId === run.id), false, 'the active scope does not list finished runs');
	assert.equal(after.complete, true, 'absence is not reported as a truncated scope');

	const byId = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 3}, {id: run.id});
	assert.equal(byId.tasks.length, 1);
	assert.equal(byId.tasks[0].state, 'complete');
	assert.equal(byId.tasks[0].canStop, false);
	assert.equal(byId.tasks[0].canInspect, true);
	assert.equal(byId.tasks[0].attemptId, liveTask.attemptId, 'attempt identity survives the terminal transition');

	// The extension keeps the finished job in memory for its cleanup window.
	const inMemory = buildTaskSnapshot({
		sessionId: session,
		state: {currentSessionId: session, asyncJobs: new Map([[run.id, {asyncId: run.id, asyncDir: run.dir, status: 'complete', startedAt}]])},
		asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 4,
	});
	const memoryTask = inMemory.tasks.find((t) => t.runId === run.id);
	assert.equal(memoryTask?.state, 'complete');
	assert.equal(memoryTask?.canStop, false);
	assert.equal(memoryTask?.attemptId, liveTask.attemptId);
});

test('delivery acceptance is a notification receipt, never task success or a fabricated turn', () => {
	const session = 'sess-lifecycle-delivery';
	const startedAt = Date.parse(real.runs[0].launchedAt) + 1_000;
	const run = writeStatus({session, state: 'complete', startedAt});
	const task = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1}, {id: run.id});
	const attemptId = task.tasks[0].attemptId;
	assert.equal(attemptId, deliveryAttemptId(session, run.id, startedAt), 'delivery uses the same attempt formula as the snapshot');

	const ledger = new DeliveryLedger({resultsDir: resultsRoot, revisions: createSessionRevisions()});
	const members = [{runId: run.id, attemptId}];
	const pending = ledger.begin(session, members, 'native');
	assert.equal(pending.phase, 'pending');

	const accepted = ledger.accept(pending, {owner: 'native'});
	assert.equal(accepted.phase, 'accepted');
	assert.match(accepted.receiptId, /^receipt-/u, 'acceptance carries an opaque receipt');
	assert.equal(accepted.nativeTurnId, undefined, 'no turn id is invented; the host must not infer one');
	assert.equal(accepted.members[0].attemptId, attemptId);

	const withDelivery = buildTaskSnapshot({
		sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 2,
		deliveries: ledger.list(session, 50),
	}, {id: run.id});
	assert.equal(withDelivery.tasks[0].state, 'complete', 'acceptance does not rewrite the task state');
	assert.equal(withDelivery.deliveries[0].phase, 'accepted');
	assert.equal(withDelivery.deliveries[0].receiptId, accepted.receiptId);
});

test('liveness covers launch, the notification wait and the native turn, then settles', () => {
	let now = Date.parse(real.runs[0].launchedAt);
	const continuations = createContinuationTracker({now: () => now, ttlMs: 15 * 60 * 1000});
	let running = true, pendingResult = false, pendingDelivery = false;
	const isActive = () => running || pendingResult || pendingDelivery || continuations.pending();

	assert.equal(isActive(), true, 'a running async task keeps the session alive');
	running = false; pendingResult = true; pendingDelivery = true;
	now += 55_000;
	assert.equal(isActive(), true, 'a result waiting for notification keeps it alive');
	pendingResult = false; pendingDelivery = false;
	continuations.promise();
	assert.equal(isActive(), true, 'a promised native turn keeps it alive');
	now += 1_900;
	continuations.started();
	assert.equal(isActive(), false, 'once the native turn starts, the host itself owns the activity');

	// A promised turn that never starts must not pin the session forever.
	now += 60_000;
	continuations.promise();
	now += 15 * 60 * 1000 + 1;
	assert.equal(continuations.pending(), false);
	assert.equal(isActive(), false);
});

test('failed and stopped runs leave the same terminal evidence as complete', () => {
	for (const state of ['failed', 'stopped']) {
		const session = `sess-lifecycle-${state}`;
		const startedAt = Date.parse(real.runs[0].launchedAt) + 1_000;
		const run = writeStatus({session, state: 'running', startedAt});
		markActive(run.id);
		run.save({state, endedAt: startedAt + 30_000});
		updateActiveRunIndex(run.dir, state);

		assert.equal(buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1}).tasks.length, 0);
		const byId = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 2}, {id: run.id});
		assert.equal(byId.tasks[0].state, state);
		assert.equal(byId.tasks[0].canStop, false);
		assert.equal(byId.tasks[0].canInspect, true);
		assert.ok(readRecentTerminalRunIndex(asyncRoot, {sessionId: session}).includes(run.id));
	}
});
