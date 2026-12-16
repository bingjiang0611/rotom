// R2/R3: read-only inspect and the in-process task RPC. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {
	root, resultsRoot, asyncRoot, cleanupFixtures, writeStatus, markActive, readState, assertUnchanged,
	createBus, createContext, registerSubagentRpcBridge, SUBAGENT_RPC_REQUEST_EVENT, SUBAGENT_RPC_DELIVERY_EVENT,
	buildInspectReply, DeliveryLedger, createSessionRevisions, deliveryAttemptId,
	writeCompletionReplay, completionReplayPath, completionArchivePath,
} from './task-fixtures.mjs';

test.after(cleanupFixtures);

test('inspect read-only leaves stale status and expired replay records untouched', () => {
	const session = randomUUID(), run = writeStatus({session, state: 'running', pid: 999999});
	writeCompletionReplay({resultsDir: resultsRoot, runId: run.id, sessionId: session, completion: {runId: run.id}, data: {summary: 'old output'}, now: 1_000, ttlMs: 1});
	const replayPath = completionReplayPath(resultsRoot, run.id), archivePath = completionArchivePath(resultsRoot, run.id);
	assert.ok(fs.existsSync(replayPath) && fs.existsSync(archivePath));
	const statusBefore = readState(run.statusPath), replayBefore = readState(replayPath);
	const reply = buildInspectReply(
		{requestId: 'read-1', asyncId: run.id},
		{state: {currentSessionId: session, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, readOnly: true, now: () => 10_000},
	);
	assert.equal(reply.error, undefined);
	assert.equal(reply.asyncId, run.id);
	assert.equal(reply.status, 'running', 'read-only inspect does not reconcile a dead pid to failed');
	assert.equal(reply.finalOutput, undefined);
	assertUnchanged(run.statusPath, statusBefore);
	assertUnchanged(replayPath, replayBefore);
	assert.ok(fs.existsSync(archivePath), 'read-only inspect keeps expired archive evidence');
	// The diagnostic slash path keeps its existing repairing behavior.
	const repaired = buildInspectReply({requestId: 'repair-1', asyncId: run.id}, {state: {currentSessionId: session, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, now: () => 10_000});
	assert.equal(repaired.error, undefined, JSON.stringify(repaired.error));
	assert.notEqual(readState(run.statusPath).bytes.toString(), statusBefore.bytes.toString(), 'the repairing path still reconciles');
	// A terminal run reaches the replay reader directly, so the contrast is visible there.
	const finished = writeStatus({session, state: 'complete'});
	writeCompletionReplay({resultsDir: resultsRoot, runId: finished.id, sessionId: session, completion: {runId: finished.id}, data: {summary: 'old output'}, now: 1_000, ttlMs: 1});
	const finishedReplay = completionReplayPath(resultsRoot, finished.id);
	assert.ok(fs.existsSync(finishedReplay));
	const deps = {state: {currentSessionId: session, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, now: () => 10_000};
	buildInspectReply({requestId: 'keep-2', asyncId: finished.id}, {...deps, readOnly: true});
	assert.ok(fs.existsSync(finishedReplay), 'read-only inspect never deletes an expired replay');
	buildInspectReply({requestId: 'repair-2', asyncId: finished.id}, deps);
	assert.equal(fs.existsSync(finishedReplay), false, 'the repairing path still removes expired replay records');
});

test('inspect keeps session matching and child resolution', () => {
	const session = randomUUID(), run = writeStatus({session, state: 'running', steps: [{agent: 'scout', status: 'running', workflowKey: 'wf-scout'}]});
	const deps = {state: {currentSessionId: session, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, readOnly: true};
	const child = buildInspectReply({requestId: 'child-1', asyncId: run.id, childId: 'wf-scout'}, deps);
	assert.equal(child.error, undefined);
	assert.equal(child.childId, 'wf-scout');
	assert.equal(child.label, 'scout');
	const foreign = buildInspectReply({requestId: 'foreign-1', asyncId: run.id}, {...deps, state: {currentSessionId: randomUUID(), asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()}});
	assert.equal(foreign.error?.code, 'foreign_session');
	assert.equal(foreign.finalOutput, undefined);
	assert.equal(foreign.messages, undefined);
});

test('task RPC declares separate capabilities and keeps every old method and envelope', async () => {
	const session = randomUUID(), run = writeStatus({session, state: 'running'});
	markActive(run.id);
	const bus = createBus(), rev = createSessionRevisions();
	const ledger = new DeliveryLedger({resultsDir: resultsRoot, revisions: rev, emit: (r) => bus.emit(SUBAGENT_RPC_DELIVERY_EVENT, r)});
	registerSubagentRpcBridge({
		events: bus,
		getContext: () => createContext(session),
		execute: async () => { throw Error('no execution in this fixture'); },
		state: {currentSessionId: session, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()},
		asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revisions: rev,
		deliveries: (id) => ledger.list(id, 50),
	});
	const ping = await bus.request('ping');
	assert.equal(ping.success, true);
	assert.deepEqual(ping.data.capabilities.snapshot, {version: 1});
	assert.deepEqual(ping.data.capabilities.resultDelivery, {version: 1});
	assert.deepEqual(ping.data.capabilities.inspect, {version: 1});
	for (const method of ['ping', 'status', 'spawn', 'steer', 'interrupt', 'stop', 'resume']) assert.ok(ping.data.methods.includes(method), `${method} stays advertised`);
	assert.ok(ping.data.methods.includes('snapshot'));
	assert.ok(ping.data.methods.includes('inspect'));
	assert.equal(ping.data.events.delivery, SUBAGENT_RPC_DELIVERY_EVENT);
	const record = ledger.begin(session, [{runId: run.id, attemptId: deliveryAttemptId(session, run.id, run.status.startedAt)}], 'native');
	await new Promise((r) => setTimeout(r, 1));
	const deliveryEvent = bus.emitted.find((e) => e.name === SUBAGENT_RPC_DELIVERY_EVENT);
	assert.equal(deliveryEvent.data.deliveryId, record.deliveryId);
	const snapshot = await bus.request('snapshot');
	assert.equal(snapshot.success, true, JSON.stringify(snapshot.error));
	assert.equal(snapshot.data.sessionId, session);
	assert.equal(typeof snapshot.data.revision, 'number');
	assert.equal(snapshot.data.complete, true);
	assert.ok(snapshot.data.tasks.some((t) => t.runId === run.id));
	assert.ok(snapshot.data.deliveries.some((d) => d.deliveryId === record.deliveryId));
	const filtered = await bus.request('snapshot', {id: run.id});
	assert.deepEqual(filtered.data.tasks.map((t) => t.runId), [run.id]);
	const badSnapshot = await bus.request('snapshot', {unexpected: true});
	assert.equal(badSnapshot.success, false);
	assert.equal(badSnapshot.error.code, 'invalid_params');
	const inspect = await bus.request('inspect', {id: run.id, lines: 5}, 'inspect-fixed');
	assert.equal(inspect.success, true);
	assert.equal(inspect.data.kind, 'pi-subagents.inspect-reply');
	assert.equal(inspect.data.requestId, 'inspect-fixed');
	assert.equal(inspect.data.asyncId, run.id);
	assert.equal(inspect.data.status, 'running');
	const badInspect = await bus.request('inspect', {id: run.id, lines: 0});
	assert.equal(badInspect.success, false);
	assert.equal(badInspect.error.code, 'invalid_params');
	const missing = await bus.request('inspect', {});
	assert.equal(missing.success, false);
	assert.equal(missing.error.code, 'invalid_params');
	// Old validation and envelopes are unchanged.
	const spawn = await bus.request('spawn', {agent: 'scout', task: 'x', async: false});
	assert.equal(spawn.success, false);
	assert.equal(spawn.error.code, 'invalid_params');
	bus.emit(SUBAGENT_RPC_REQUEST_EVENT, {version: 2, requestId: 'v2', method: 'ping'});
	await new Promise((r) => setTimeout(r, 1));
	assert.equal(bus.repliesOf('v2').at(-1)?.data.error.code, 'unsupported_version');
});

test('stop still refuses another session before touching artifacts', async () => {
	const session = randomUUID(), foreign = writeStatus({session: randomUUID(), state: 'running', pid: 999999});
	const bus = createBus();
	registerSubagentRpcBridge({
		events: bus,
		getContext: () => createContext(session),
		execute: async () => { throw Error('no execution in this fixture'); },
		state: {currentSessionId: session, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()},
		asyncDirRoot: asyncRoot, resultsDir: resultsRoot,
		kill: () => { throw Error('must not signal a foreign run'); },
	});
	const before = readState(foreign.statusPath);
	const reply = await bus.request('stop', {id: foreign.id});
	assert.equal(reply.success, false);
	assert.equal(reply.error.code, 'not_found');
	assertUnchanged(foreign.statusPath, before);
});
