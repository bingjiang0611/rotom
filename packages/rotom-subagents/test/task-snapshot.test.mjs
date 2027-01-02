// R2: read-only task snapshot and the delivery ledger. Synthetic only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {
	root, resultsRoot, asyncRoot, cleanupFixtures, writeStatus, markActive, releaseActiveRunIndex, readState, assertUnchanged,
	createAsyncJobTracker, createBus,
	buildTaskSnapshot, TaskSnapshotError, DeliveryLedger, createSessionRevisions,
	createSnapshotRevisionTracker, deliveryAttemptId, deliveryIdFor, readDeliveryRecords, writePrivateAtomicJson,
} from './task-fixtures.mjs';

test.after(cleanupFixtures);

for (const terminal of ['stopped', 'complete']) test(`one runner keeps one attempt across startup, active status, fast ${terminal} and result-only recovery`, () => {
	const sessionId = randomUUID(), id = randomUUID(), runnerProcessInstanceId = randomUUID();
	const state = {currentSessionId: sessionId, asyncJobs: new Map(), cleanupTimers: new Map()};
	const tracker = createAsyncJobTracker({events: createBus()}, state, asyncRoot, {resultsDir: resultsRoot, widgetEnabled: false, platform: 'darwin'});
	const deps = {sessionId, state, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1};
	const snapshot = () => buildTaskSnapshot(deps).tasks.find(t => t.runId === id);
	const runnerStart = 1700000000100;
	const run = writeStatus({id, session: sessionId, startedAt: runnerStart, extra: {runnerProcessInstanceId}});
	try {
		tracker.handleStarted({id, sessionId, runnerProcessInstanceId, asyncDir: run.dir, pid: process.pid, agent: 'scout'});
		const queued = snapshot();
		markActive(id);
		const active = snapshot();
		assert.equal(active.state, 'running');
		assert.equal(active.attemptId, queued.attemptId, 'the runner starts later than the queue receipt');
		assert.equal(state.asyncJobs.get(id).startedAt, undefined, 'no runner start time inferred from the parent clock');
		run.save({state: terminal, endedAt: runnerStart + 5});
		releaseActiveRunIndex(run.dir);
		const result = {id, sessionId, runnerProcessInstanceId, startedAt: runnerStart, state: terminal, success: terminal === 'complete', mode: 'single'};
		tracker.handleComplete(result);
		assert.equal(snapshot().state, terminal);
		assert.equal(snapshot().attemptId, active.attemptId);
		assert.equal(buildTaskSnapshot(deps, {id}).tasks[0].attemptId, active.attemptId);
		writePrivateAtomicJson(path.join(resultsRoot, `${id}.json`), result);
		fs.rmSync(run.dir, {recursive: true});
		assert.equal(buildTaskSnapshot(deps, {id}).tasks[0].attemptId, active.attemptId);
	} finally {
		tracker.dispose();
		for (const timer of state.cleanupTimers.values()) clearTimeout(timer);
	}
});

test('distinct launches at the same millisecond never share a task or workflow-step identity', () => {
	const sessionId = randomUUID(), id = randomUUID(), startedAt = 1700000000100;
	const deps = {sessionId, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1};
	const run = writeStatus({session: sessionId, id, mode: 'workflow', startedAt, steps: [{agent: 'scout', status: 'running', workflowKey: 'first'}]});
	const snapshotIds = () => buildTaskSnapshot(deps, {id}).tasks.map(t => t.attemptId);
	const legacy = snapshotIds();
	assert.equal(legacy[0], deliveryAttemptId(sessionId, id, startedAt));
	run.save({runnerProcessInstanceId: randomUUID()});
	const first = snapshotIds();
	run.save({runnerProcessInstanceId: randomUUID()});
	const second = snapshotIds();
	assert.equal(first.length, 2);
	assert.equal(new Set([...legacy, ...first, ...second]).size, 6);
});

test('restored running jobs retain the same attempt when the active marker goes away', () => {
	const sessionId = randomUUID(), runnerProcessInstanceId = randomUUID();
	const run = writeStatus({session: sessionId, steps: [{agent: 'scout', status: 'running'}], extra: {runnerProcessInstanceId}});
	markActive(run.id);
	const state = {currentSessionId: sessionId, asyncJobs: new Map(), cleanupTimers: new Map()};
	const tracker = createAsyncJobTracker({events: createBus()}, state, asyncRoot, {resultsDir: resultsRoot, widgetEnabled: false, platform: 'darwin'});
	const deps = {sessionId, state, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1};
	try {
		const original = buildTaskSnapshot(deps, {id: run.id}).tasks[0];
		tracker.restoreActiveJobs();
		releaseActiveRunIndex(run.dir);
		const restored = buildTaskSnapshot(deps).tasks.find(t => t.runId === run.id);
		assert.equal(restored.attemptId, original.attemptId);
		assert.equal(restored.state, 'running');
	} finally {
		tracker.dispose();
		for (const timer of state.cleanupTimers.values()) clearTimeout(timer);
	}
});

test('a stale active marker cannot replace a queued successor or authorize a run-only control', () => {
	const sessionId = randomUUID(), previous = randomUUID(), current = randomUUID();
	const run = writeStatus({session: sessionId, extra: {runnerProcessInstanceId: previous}});
	markActive(run.id);
	const memory = {asyncId: run.id, asyncDir: run.dir, sessionId, status: 'queued', runnerProcessInstanceId: current};
	const state = {currentSessionId: sessionId, asyncJobs: new Map([[run.id, memory]])};
	const deps = {sessionId, state, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1};
	const snap = buildTaskSnapshot(deps);
	assert.equal(snap.complete, false);
	assert.deepEqual(snap.tasks.map(t => t.attemptId).sort(), [
		deliveryAttemptId(sessionId, run.id, undefined, previous), deliveryAttemptId(sessionId, run.id, undefined, current),
	].sort());
	assert.ok(snap.tasks.every(t => !t.canStop && !t.canInspect));
	run.save({runnerProcessInstanceId: current});
	const ready = buildTaskSnapshot(deps);
	assert.equal(ready.complete, true);
	assert.equal(ready.tasks.length, 1);
	assert.equal(ready.tasks[0].attemptId, deliveryAttemptId(sessionId, run.id, undefined, current));
	assert.equal(ready.tasks[0].canStop, true);
});

test('restoring an older running status cannot displace a newly queued writer', () => {
	const sessionId = randomUUID(), current = randomUUID();
	const run = writeStatus({session: sessionId, steps: [{agent: 'scout', status: 'running'}], extra: {runnerProcessInstanceId: randomUUID()}});
	markActive(run.id);
	const state = {currentSessionId: sessionId, asyncJobs: new Map(), cleanupTimers: new Map()};
	const tracker = createAsyncJobTracker({events: createBus()}, state, asyncRoot, {resultsDir: resultsRoot, widgetEnabled: false, platform: 'darwin'});
	try {
		tracker.handleStarted({id: run.id, sessionId, runnerProcessInstanceId: current, asyncDir: run.dir, pid: process.pid, agent: 'scout'});
		tracker.restoreActiveJobs();
		assert.equal(state.asyncJobs.get(run.id).runnerProcessInstanceId, current);
		assert.equal(state.asyncJobs.get(run.id).status, 'queued');
	} finally {
		tracker.dispose();
		for (const timer of state.cleanupTimers.values()) clearTimeout(timer);
	}
});

test('late completion cannot terminate a new runner with the same run id', () => {
	const sessionId = randomUUID(), id = randomUUID(), previous = randomUUID(), current = randomUUID();
	const state = {currentSessionId: sessionId, asyncJobs: new Map(), cleanupTimers: new Map()};
	const tracker = createAsyncJobTracker({events: createBus()}, state, asyncRoot, {resultsDir: resultsRoot, widgetEnabled: false, platform: 'darwin'});
	try {
		tracker.handleStarted({id, sessionId, runnerProcessInstanceId: current, agent: 'scout'});
		tracker.handleComplete({id, sessionId, runnerProcessInstanceId: previous, state: 'stopped'});
		assert.equal(state.asyncJobs.get(id).status, 'queued');
		tracker.handleComplete({id, sessionId, runnerProcessInstanceId: current, state: 'complete'});
		assert.equal(state.asyncJobs.get(id).status, 'complete');
	} finally {
		tracker.dispose();
		for (const timer of state.cleanupTimers.values()) clearTimeout(timer);
	}
});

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

test('snapshot exposes safe public names and per-attempt model evidence without prompt text', () => {
	const session = randomUUID(), startedAt = 1700000000000;
	const usage = {input: 10, output: 4, cacheRead: 1, cacheWrite: 0, cost: 0.25, turns: 2};
	const workflow = writeStatus({session, state: 'running', mode: 'workflow', startedAt, steps: [
		{agent: 'scout', status: 'running', workflowKey: 'wf-scout', label: 'Recon', description: '[prompt redacted]', modelAttempts: [
			{model: 'up/a', success: false, error: 'overloaded', usage},
			{model: 'up/b', success: true, usage: {input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1}},
			{model: 'up/c', success: false, error: 'e'.repeat(1000), usage: {input: Number.NaN}},
		]},
		{agent: 'builder', status: 'queued', workflowKey: 'wf-builder', description: '[prompt redacted]'},
		{agent: 'tester', status: 'queued', workflowKey: 'wf-tester', description: 'secret prompt text'},
	]});
	markActive(workflow.id);
	const snap = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	const parent = snap.tasks.find((task) => task.runId === workflow.id && task.kind === 'workflow');
	assert.equal(parent.label, 'scout', 'a redacted placeholder never overrides the agent');
	assert.equal(parent.displayTitle, 'Recon', 'the running step explicit label wins the title');
	assert.equal(parent.agentName, 'scout');
	assert.equal(parent.modelAttempts, undefined, 'workflow parents leave attempts to their step tasks');
	const scout = snap.tasks.find((task) => task.childId === 'wf-scout');
	assert.equal(scout.label, 'Recon');
	assert.equal(scout.displayTitle, 'Recon');
	assert.equal(scout.agentName, 'scout');
	assert.equal(scout.modelAttempts.length, 3);
	assert.deepEqual(scout.modelAttempts[0], {model: 'up/a', success: false, error: 'overloaded', usage});
	assert.deepEqual(scout.modelAttempts[1], {model: 'up/b', success: true, usage: {input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1}}, 'proven zero cost stays, absent error stays absent');
	assert.equal('usage' in scout.modelAttempts[2], false, 'invalid usage is omitted, not zero');
	assert.equal(scout.modelAttempts[2].error.length, 240, 'attempt errors stay bounded');
	const builder = snap.tasks.find((task) => task.childId === 'wf-builder');
	assert.equal(builder.label, 'builder');
	assert.equal(builder.displayTitle, 'builder');
	assert.equal(builder.agentName, 'builder');
	assert.equal(builder.modelAttempts, undefined);
	const tester = snap.tasks.find((task) => task.childId === 'wf-tester');
	assert.equal(tester.label, 'tester', 'a step description is never a public name');
	assert.equal(tester.displayTitle, 'tester');
	assert.doesNotMatch(JSON.stringify(snap), /prompt redacted|secret prompt text/u, 'prompt text and placeholders never enter public names');
});

test('snapshot names memory jobs and result-only tasks from proven roles and attempts', () => {
	const session = randomUUID(), startedAt = 1700000000000;
	const jobDir = path.join(asyncRoot, 'mem-job');
	fs.mkdirSync(jobDir, {recursive: true});
	const usage = {input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1};
	const snap = buildTaskSnapshot({sessionId: session, state: {currentSessionId: session, asyncJobs: new Map([
		['mem-1', {asyncId: 'mem-1', asyncDir: jobDir, status: 'running', startedAt, sessionId: session, description: '[prompt redacted]', mode: 'single', agents: ['scout'], steps: [
			{agent: 'scout', status: 'running', description: '[prompt redacted]', modelAttempts: [{model: 'up/a', success: true, usage}]},
		]}],
	])}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	const memory = snap.tasks.find((task) => task.runId === 'mem-1');
	assert.equal(memory.label, 'scout', 'redacted description does not override the role list');
	assert.equal(memory.displayTitle, 'scout');
	assert.equal(memory.agentName, 'scout');
	assert.deepEqual(memory.modelAttempts, [{model: 'up/a', success: true, usage}], 'a single run owns its step attempts');
	const resultRun = randomUUID();
	writePrivateAtomicJson(path.join(resultsRoot, `${resultRun}.json`), {
		runId: resultRun, sessionId: session, state: 'complete', success: true, mode: 'chain', agent: 'chain:scout->builder',
		timestamp: startedAt + 5_000, durationMs: 5_000,
		results: [
			{agent: 'scout', success: true, modelAttempts: [{model: 'up/a', success: true, usage}]},
			{agent: 'builder', success: false, error: 'boom', modelAttempts: [{model: 'up/b', success: false, error: 'denied'}]},
		],
	});
	const resultOnly = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1}, {id: resultRun});
	const task = resultOnly.tasks[0];
	assert.equal(task.label, 'chain:scout->builder', 'label keeps the existing result-agent value');
	assert.equal(task.displayTitle, 'scout, builder', 'a multi-role result names all proven roles');
	assert.equal(task.agentName, 'scout');
	assert.equal(task.attemptId, deliveryAttemptId(session, resultRun, startedAt), 'result-only attempt identity comes from durable start evidence');
	assert.deepEqual(task.modelAttempts, [
		{model: 'up/a', success: true, usage},
		{model: 'up/b', success: false, error: 'denied'},
	]);
	const workflowResultRun = randomUUID();
	writePrivateAtomicJson(path.join(resultsRoot, `${workflowResultRun}.json`), {
		runId: workflowResultRun, sessionId: session, state: 'complete', success: true, mode: 'workflow', startedAt, displayTitle: 'Release flow',
		results: [{agent: 'scout', modelAttempts: [{model: 'up/a', success: true, usage}]}],
	});
	const workflowResult = buildTaskSnapshot({sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1}, {id: workflowResultRun}).tasks[0];
	assert.equal(workflowResult.kind, 'workflow');
	assert.equal(workflowResult.displayTitle, 'Release flow', 'the durable result title wins');
	assert.equal(workflowResult.agentName, 'scout');
	assert.deepEqual(workflowResult.modelAttempts, [{model: 'up/a', success: true, usage}], 'a result-only workflow keeps attempts on the parent');
});

test('composite role labels never become public roles or titles', () => {
	const session = randomUUID(), startedAt = 1700000000000;
	const snap = buildTaskSnapshot({sessionId: session, state: {currentSessionId: session, asyncJobs: new Map([
		['chain-only', {asyncId: 'chain-only', status: 'running', startedAt, sessionId: session, description: 'secret prompt text', mode: 'chain', agents: ['chain:scout->builder']}],
		['mixed', {asyncId: 'mixed', status: 'running', startedAt, sessionId: session, description: 'secret prompt text', mode: 'single', agents: ['parallel:scout+builder', 'scout']}],
		['explicit', {asyncId: 'explicit', status: 'running', startedAt, sessionId: session, mode: 'chain', agents: ['chain:scout->builder'], steps: [
			{agent: 'scout', status: 'running', label: 'Recon', description: 'secret prompt text'},
		]}],
	])}, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1});
	const byId = (id) => snap.tasks.find((task) => task.runId === id);
	const chainOnly = byId('chain-only');
	assert.equal(chainOnly.label, 'chain:scout->builder', 'label keeps the existing non-prompt agent list shape');
	assert.equal('displayTitle' in chainOnly, false, 'a composite chain label is not a public title');
	assert.equal('agentName' in chainOnly, false, 'a composite chain label is not one agent role');
	const mixed = byId('mixed');
	assert.equal(mixed.displayTitle, 'scout', 'only the proven role from a mixed list names the run');
	assert.equal(mixed.agentName, 'scout');
	assert.doesNotMatch(`${mixed.displayTitle ?? ''} ${mixed.agentName ?? ''}`, /chain:|parallel:/u);
	const explicit = byId('explicit');
	assert.equal(explicit.displayTitle, 'Recon', 'an explicit step label still wins');
	assert.equal(explicit.agentName, 'scout');
	assert.doesNotMatch(JSON.stringify(snap), /secret prompt text/u, 'prompt text never enters public names');
	const labeledResultRun = randomUUID(), bareResultRun = randomUUID();
	writePrivateAtomicJson(path.join(resultsRoot, `${labeledResultRun}.json`), {
		runId: labeledResultRun, sessionId: session, state: 'complete', success: true, mode: 'chain', agent: 'chain:scout->builder', label: 'parallel:scout+builder',
		timestamp: startedAt + 5_000, durationMs: 5_000,
		results: [{agent: 'scout', success: true}, {agent: 'builder', success: true}],
	});
	writePrivateAtomicJson(path.join(resultsRoot, `${bareResultRun}.json`), {
		runId: bareResultRun, sessionId: session, state: 'complete', success: true, mode: 'chain', agent: 'chain:scout->builder',
		timestamp: startedAt + 5_000, durationMs: 5_000,
	});
	const deps = {sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: () => 1};
	const labeledResult = buildTaskSnapshot(deps, {id: labeledResultRun}).tasks[0];
	assert.equal(labeledResult.displayTitle, 'scout, builder', 'a composite result label falls through to the proven role list');
	assert.equal(labeledResult.agentName, 'scout');
	const bareResult = buildTaskSnapshot(deps, {id: bareResultRun}).tasks[0];
	assert.equal('displayTitle' in bareResult, false, 'a bare composite result has no public title');
	assert.equal('agentName' in bareResult, false, 'a bare composite result has no proven role');
	for (const agent of [' \tchain:scout->builder', '\u001b[31mparallel:scout+builder']) {
		const paddedResultRun = randomUUID();
		writePrivateAtomicJson(path.join(resultsRoot, `${paddedResultRun}.json`), {
			runId: paddedResultRun, sessionId: session, state: 'complete', success: true, mode: 'chain', agent,
			timestamp: startedAt + 5_000, durationMs: 5_000,
		});
		const paddedResult = buildTaskSnapshot(deps, {id: paddedResultRun}).tasks[0];
		assert.equal('displayTitle' in paddedResult, false, 'leading whitespace or controls never bypass the composite title guard');
		assert.equal('agentName' in paddedResult, false, 'leading whitespace or controls never bypass the composite role guard');
	}
});

test('snapshot revision advances when only per-attempt evidence changes', () => {
	const session = randomUUID(), run = writeStatus({session, state: 'running', steps: [
		{agent: 'worker', status: 'running', description: '[prompt redacted]', modelAttempts: [{model: 'up/a', success: false, error: 'first'}]},
	]});
	markActive(run.id);
	const rev = createSessionRevisions(), snapshotRevisions = createSnapshotRevisionTracker(rev);
	const deps = {sessionId: session, asyncDirRoot: asyncRoot, resultsDir: resultsRoot, revision: (s) => snapshotRevisions.next(session, s)};
	const first = buildTaskSnapshot(deps);
	assert.equal(first.tasks[0].modelAttempts.length, 1);
	run.save({steps: [
		{agent: 'worker', status: 'running', description: '[prompt redacted]', modelAttempts: [
			{model: 'up/a', success: false, error: 'first'},
			{model: 'up/b', success: true, usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1}},
		]},
	]});
	const second = buildTaskSnapshot(deps);
	assert.ok(second.revision > first.revision, 'new attempt evidence changes the observed snapshot');
	assert.equal(second.tasks[0].modelAttempts.length, 2);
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

test('the first delivery after a full ledger reopens survives both transitions and another restart', () => {
	const sessionId = randomUUID();
	const members = id => [{runId: id, attemptId: deliveryAttemptId(sessionId, id, 1)}];
	const records = Array.from({length: 200}, (_, index) => {
		const batch = members('old-' + index);
		return {sessionId, members: batch, deliveryId: deliveryIdFor(sessionId, batch), owner: 'native',
			phase: 'accepted', receiptId: 'receipt-' + index, revision: index + 101};
	});
	const file = path.join(resultsRoot, 'delivery-ledger', `${encodeURIComponent(sessionId)}.json`);
	writePrivateAtomicJson(file, {version: 1, sessionId, records});
	const revisions = createSessionRevisions();
	const ledger = new DeliveryLedger({resultsDir: resultsRoot, revisions});
	const first = ledger.begin(sessionId, members('first'), 'native');
	assert.equal(ledger.pendingCount(sessionId), 1);
	assert.ok(first.revision > records.at(-1).revision);
	assert.equal(ledger.list(sessionId).records.length, 200);
	assert.equal(ledger.list(sessionId).records[0].deliveryId, first.deliveryId);
	assert.equal(ledger.list(sessionId).records.at(-1).deliveryId, records[1].deliveryId);
	const accepted = ledger.accept(first);
	assert.ok(accepted.revision > first.revision);
	assert.equal(ledger.pendingCount(sessionId), 0);
	ledger.close();
	const fresh = createSessionRevisions();
	const reopened = new DeliveryLedger({resultsDir: resultsRoot, revisions: fresh});
	assert.deepEqual(reopened.list(sessionId).records[0], accepted);
	assert.ok(createSnapshotRevisionTracker(fresh).next(sessionId, 'fresh') > accepted.revision);
	assert.equal(fresh.current(randomUUID()), 0);
});

test('a replay uses the newer of the live and persisted revision before its first direct transition', () => {
	const session = randomUUID();
	const members = [{runId: 'r', attemptId: deliveryAttemptId(session, 'r', 1)}];
	const original = new DeliveryLedger({resultsDir: resultsRoot, revisions: createSessionRevisions()});
	const pending = original.begin(session, members, 'native');
	original.close();
	const previous = readDeliveryRecords(resultsRoot, session).records[0].revision;
	const revisions = createSessionRevisions();
	const recovered = new DeliveryLedger({resultsDir: resultsRoot, revisions});
	const failed = recovered.fail(pending, 'failed');
	assert.ok(failed.revision > previous);
	const current = revisions.next(session);
	const fresh = new DeliveryLedger({resultsDir: resultsRoot, revisions});
	assert.ok(fresh.accept(pending).revision > current);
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
