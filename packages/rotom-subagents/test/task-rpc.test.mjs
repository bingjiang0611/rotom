// R2/R3: read-only inspect and the in-process task RPC. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {
	root, resultsRoot, asyncRoot, cleanupFixtures, writeStatus, markActive, readState, assertUnchanged,
	createBus, createContext, registerSubagentRpcBridge, SUBAGENT_RPC_REQUEST_EVENT, SUBAGENT_RPC_DELIVERY_EVENT,
	buildInspectReply, DeliveryLedger, createSessionRevisions, deliveryAttemptId,
	writeCompletionReplay, completionReplayPath, completionArchivePath,
	watchAsyncControlInbox, recordWaitCompletion, collectWaitCompletions, writeAsyncResultFile,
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
	assert.equal(ping.data.capabilities.stop, true);
	assert.deepEqual(ping.data.capabilities.stopAttempt, {version: 1});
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

test('a run-only stop cannot signal a different runner after a replacement launch', async () => {
	const session = randomUUID(), run = writeStatus({session, extra: {runnerProcessInstanceId: randomUUID()}});
	const bus = createBus(), signals = [];
	registerSubagentRpcBridge({
		events: bus,
		getContext: () => createContext(session),
		execute: async () => { throw Error('no execution in this fixture'); },
		state: {currentSessionId: session, asyncJobs: new Map([[run.id, {
			asyncId: run.id, sessionId: session, runnerProcessInstanceId: randomUUID(), status: 'queued', asyncDir: run.dir,
		}]]), foregroundControls: new Map(), foregroundRuns: new Map()},
		asyncDirRoot: asyncRoot, resultsDir: resultsRoot,
		kill: (_pid, signal) => { signals.push(signal); return true; },
	});
	const before = readState(run.statusPath);
	const reply = await bus.request('stop', {id: run.id});
	assert.equal(reply.success, false);
	assert.equal(reply.error.code, 'invalid_state');
	assert.deepEqual(signals, []);
	assertUnchanged(run.statusPath, before);
});

function stopFixture(onProbe) {
	const session = randomUUID(), writer = randomUUID(), run = writeStatus({session, extra: {runnerProcessInstanceId: writer}});
	const bus = createBus(), signals = [];
	const job = {asyncId: run.id, sessionId: session, runnerProcessInstanceId: writer, status: 'running', asyncDir: run.dir};
	const state = {currentSessionId: session, asyncJobs: new Map([[run.id, job]]), foregroundControls: new Map(), foregroundRuns: new Map()};
	registerSubagentRpcBridge({
		events: bus, state, getContext: () => createContext(session),
		execute: async () => { throw Error('no execution in this fixture'); },
		asyncDirRoot: asyncRoot, resultsDir: resultsRoot,
		kill: (_pid, signal) => { signals.push(signal); onProbe?.(run); return true; },
	});
	const consume = runnerProcessInstanceId => {
		let stopped = false;
		const dispose = watchAsyncControlInbox(run.dir, {runnerProcessInstanceId, onInterrupt() {}, onStop() { stopped = true; }});
		dispose();
		return stopped;
	};
	return {session, writer, run, bus, signals, consume, state, job};
}

test('v1 stop validates an exact attempt before probing a successor with the same run id', async () => {
	const {session, writer, run, bus, signals, consume} = stopFixture();
	const attemptId = deliveryAttemptId(session, run.id, undefined, writer);
	for (const [candidate, code] of [
		[deliveryAttemptId(session, run.id, undefined, randomUUID()), 'invalid_state'],
		[' ' + attemptId, 'invalid_params'], [attemptId + '\n', 'invalid_params'], [null, 'invalid_params'], [1, 'invalid_params'],
	]) {
		const reply = await bus.request('stop', {id: run.id, attemptId: candidate});
		assert.equal(reply.error?.code, code);
	}
	assert.deepEqual(signals, []);
	assert.equal(consume(writer), false);
	const accepted = await bus.request('stop', {id: run.id, attemptId});
	assert.equal(accepted.data?.state, 'stopping');
	assert.equal(consume(writer), true);
	assert.equal(consume(writer), false);
});

for (const dead of [true, false]) test('stop cannot rewrite a successor installed during a ' + (dead ? 'dead' : 'live') + ' PID check', async () => {
	const successor = randomUUID();
	const {session, writer, run, bus, consume} = stopFixture(current => {
		current.save({runnerProcessInstanceId: successor});
		if (dead) throw Object.assign(Error('previous writer exited'), {code: 'ESRCH'});
	});
	const reply = await bus.request('stop', {id: run.id, attemptId: deliveryAttemptId(session, run.id, undefined, writer)});
	assert.equal(reply.error?.code, 'invalid_state');
	assert.equal(consume(successor), false);
	assert.equal(consume(writer), false);
	assert.equal(JSON.parse(fs.readFileSync(run.statusPath, 'utf8')).runnerProcessInstanceId, successor);
	assert.equal(fs.existsSync(path.join(resultsRoot, run.id + '.json')), false);
});

test('an old v1 client still stops a live run and the portable inbox cannot stop the next writer', async () => {
	const {writer, run, bus, consume} = stopFixture();
	assert.equal((await bus.request('stop', {id: run.id})).data?.state, 'stopping');
	const successor = randomUUID();
	run.save({runnerProcessInstanceId: successor});
	assert.equal(consume(successor), false);
	assert.equal(consume(writer), true);
});

test('inspect refuses a conflicted active runner without exposing its output', async () => {
	const {run, bus, job} = stopFixture();
	job.runnerProcessInstanceId = randomUUID();
	const reply = await bus.request('inspect', {id: run.id});
	assert.equal(reply.data?.error?.code, 'stale');
	assert.equal(reply.data?.finalOutput, undefined);
});

for (const source of ['result', 'replay']) test('inspect and wait never attach a previous writer’s ' + source + ' to a successor', () => {
	const {run, session, state, writer} = stopFixture();
	const previous = randomUUID(), data = {runId: run.id, sessionId: session, runnerProcessInstanceId: previous,
		state: 'complete', success: true, agent: 'scout', summary: 'previous output', results: [{agent: 'scout', output: 'previous output', success: true}]};
	const terminal = [{id: run.id, sessionId: session, runnerProcessInstanceId: writer}];
	const inspect = () => buildInspectReply({requestId: 'cross-writer', asyncId: run.id}, {state, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, readOnly: true});
	if (source === 'result') writeAsyncResultFile(path.join(resultsRoot, run.id + '.json'), data);
	else {
		state.asyncJobs.clear();
		recordWaitCompletion(state, run.id, data, Date.now(), 60_000, {sessionId: session, resultsDir: resultsRoot});
	}
	assert.equal(inspect().finalOutput, undefined);
	assert.equal(collectWaitCompletions(terminal, state, resultsRoot), undefined);
	state.completedResults?.clear();
	assert.equal(collectWaitCompletions(terminal, state, resultsRoot), undefined);
	run.save({runnerProcessInstanceId: previous, state: 'complete'});
	state.asyncJobs.clear();
	terminal[0].runnerProcessInstanceId = previous;
	assert.equal(collectWaitCompletions(terminal, state, resultsRoot)?.[0].agent, 'scout');
	assert.equal(inspect().finalOutput, 'previous output');
});

test('inspect and wait read the matching pending result without replacing the unclaimed public result', () => {
	const {run, session, state, writer} = stopFixture();
	const resultPath = path.join(resultsRoot, run.id + '.json');
	const old = {sessionId: session, runId: run.id, runnerProcessInstanceId: randomUUID(), success: true, state: 'complete', summary: 'old'};
	writeAsyncResultFile(resultPath, old);
	writeAsyncResultFile(resultPath, {...old, runnerProcessInstanceId: writer, agent: 'current', summary: 'current'});
	const before = readState(resultPath);
	const inspect = buildInspectReply({requestId: 'both', asyncId: run.id}, {state, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, readOnly: true});
	assert.equal(inspect.finalOutput, 'current');
	const completions = collectWaitCompletions([{id: run.id, sessionId: session, runnerProcessInstanceId: writer}], state, resultsRoot);
	assert.equal(completions?.[0]?.agent, 'current');
	assertUnchanged(resultPath, before);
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
