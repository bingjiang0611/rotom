// Emit sanitized, rerunnable protocol fixtures for host integrations (R1–R3).
//
// Everything here is synthetic: fixed ids, no real session content, no model,
// no child process. The builders under src/ produce the payloads, so a fixture
// that drifts from the shipped shape fails `test/protocol-fixtures.test.mjs`.
//
// Usage: ROTOM_PI=<pi cli.js> node --experimental-strip-types scripts/emit-protocol-fixtures.mjs [outDir]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {probePiVersion} from '../../../rotom/runtime/verify-pi-runtime.mjs';
import {snapshot} from './source.mjs';

const FIXTURE_SESSION = 'sess-fixture-0001';
const FIXTURE_RUN = '11111111-1111-4111-8111-111111111111';
const FIXTURE_WORKFLOW = '22222222-2222-4222-8222-222222222222';
const FIXTURE_FINISHED = '33333333-3333-4333-8333-333333333333';

async function loadModules() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rotom-protocol-fixtures-')));
	const source = snapshot(root), load = (file) => import(pathToFileURL(path.join(source, file)));
	const pi = await probePiVersion({executable: process.env.ROTOM_PI ?? process.env.ROTOM_VERIFIED_PI_EXECUTABLE});
	const parentURL = pathToFileURL(path.join(pi.packageRoot, 'package.json')).href;
	const hooks = registerHooks({resolve(specifier, ctx, next) {
		return next(specifier, specifier.startsWith('@earendil-works/') ? {...ctx, parentURL} : ctx);
	}});
	const oldEnv = {...process.env}, oldFetch = globalThis.fetch;
	const base = path.join(root, 'store');
	const {initializeExecutionStore} = await load('src/shared/execution-store.ts');
	initializeExecutionStore(base);
	Object.assign(process.env, {HOME: root, PI_SUBAGENTS_TEMP_ROOT: base, PI_SUBAGENTS_EXECUTION_SCOPE: 'owned-process-groups-v2'});
	globalThis.fetch = () => { throw Error('Network forbidden in protocol fixtures'); };
	const modules = {
		writePrivateAtomicJson: (await load('src/shared/atomic-json.ts')).writePrivateAtomicJson,
		taskSnapshot: await load('src/runs/background/task-snapshot.ts'),
		deliveryLedger: await load('src/runs/background/delivery-ledger.ts'),
		inspect: await load('src/runs/background/inspect-rpc.ts'),
		liveness: await load('src/runs/background/session-liveness.ts'),
		replay: await load('src/runs/background/completion-replay.ts'),
		root,
	};
	return {modules, cleanup() {
		hooks.deregister();
		globalThis.fetch = oldFetch;
		for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
		Object.assign(process.env, oldEnv);
	}};
}

function writeStatus({writePrivateAtomicJson, asyncRoot, id, session, state, mode = 'single', pid, startedAt, steps}) {
	const dir = path.join(asyncRoot, id);
	fs.mkdirSync(dir, {recursive: true, mode: 0o700});
	const status = {
		runId: id, sessionId: session, mode, state, ...(pid !== undefined ? {pid} : {}),
		startedAt, lastUpdate: startedAt, cwd: '/tmp/synthetic-project', ...(steps ? {steps} : {}),
	};
	writePrivateAtomicJson(path.join(dir, 'status.json'), status);
	return {id, dir, status};
}

/** Build every fixture payload. Each object is plain JSON. */
export async function buildProtocolFixtures() {
	const {modules, cleanup} = await loadModules();
	const {writePrivateAtomicJson, taskSnapshot, deliveryLedger: ledgerModule, inspect, liveness, replay} = modules;
	try {
		const asyncRoot = path.join(modules.root, 'async'), resultsRoot = path.join(modules.root, 'results');
		fs.mkdirSync(asyncRoot, {mode: 0o700});
		fs.mkdirSync(resultsRoot, {mode: 0o700});
		const startedAt = 1_767_000_000_000;

		const fixtureStartedAt = startedAt + 1;
		writeStatus({
			writePrivateAtomicJson, asyncRoot, id: FIXTURE_RUN, session: FIXTURE_SESSION, state: 'running', pid: process.pid, startedAt: fixtureStartedAt,
			steps: [{
				agent: 'worker', status: 'running', description: '[prompt redacted]', startedAt: fixtureStartedAt,
				modelAttempts: [
					{model: 'fixture/model-a', success: false, error: 'fixture provider overloaded', usage: {input: 10, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1}},
					{model: 'fixture/model-b', success: true, usage: {input: 12, output: 6, cacheRead: 2, cacheWrite: 0, cost: 0.002, turns: 1}},
				],
			}],
		});
		writeStatus({
			writePrivateAtomicJson, asyncRoot, id: FIXTURE_WORKFLOW, session: FIXTURE_SESSION, state: 'running', mode: 'workflow', pid: process.pid, startedAt: startedAt + 2,
			steps: [
				{agent: 'scout', status: 'running', workflowKey: 'wf-scout', label: 'Recon', description: '[prompt redacted]', startedAt: startedAt + 3,
					modelAttempts: [{model: 'fixture/model-a', success: true, usage: {input: 8, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1}}]},
				{agent: 'builder', status: 'queued', workflowKey: 'wf-builder', description: '[prompt redacted]', startedAt: startedAt + 4},
			],
		});
		writeStatus({writePrivateAtomicJson, asyncRoot, id: FIXTURE_FINISHED, session: FIXTURE_SESSION, state: 'complete', startedAt: startedAt + 5});
		const activeDir = path.join(asyncRoot, '.active-runs');
		fs.mkdirSync(activeDir, {recursive: true, mode: 0o700});
		for (const id of [FIXTURE_RUN, FIXTURE_WORKFLOW]) fs.writeFileSync(path.join(activeDir, id), '');

		const emitted = [];
		const ledger = new ledgerModule.DeliveryLedger({
			resultsDir: resultsRoot,
			revisions: ledgerModule.createSessionRevisions(),
			now: () => startedAt + 100,
			emit: (record) => emitted.push(structuredClone(record)),
		});
		const first = ledger.begin(FIXTURE_SESSION, [
			{runId: FIXTURE_RUN, attemptId: ledgerModule.deliveryAttemptId(FIXTURE_SESSION, FIXTURE_RUN, startedAt + 1)},
		], 'native');
		ledger.accept(first, {owner: 'native', receiptId: 'receipt-fixture-1', nativeTurnId: 'turn-fixture-1'});
		const second = ledger.begin(FIXTURE_SESSION, [
			{runId: FIXTURE_WORKFLOW, attemptId: ledgerModule.deliveryAttemptId(FIXTURE_SESSION, FIXTURE_WORKFLOW, startedAt + 2)},
		], 'native');
		// Pending stays pending: the fixture never invents acceptance.
		const records = ledger.list(FIXTURE_SESSION, 10).records;
		const deliveryEvent = {
			name: ledgerModule.SUBAGENT_RPC_DELIVERY_EVENT,
			data: emitted.find((record) => record.deliveryId === first.deliveryId && record.phase === 'accepted'),
		};
		const snapshotBase = {
			sessionId: FIXTURE_SESSION,
			asyncDirRoot: asyncRoot,
			resultsDir: resultsRoot,
			deliveries: ledger.list(FIXTURE_SESSION, 50),
		};
		const snapshotAll = taskSnapshot.buildTaskSnapshot({...snapshotBase, revision: () => 7});
		const snapshotFiltered = taskSnapshot.buildTaskSnapshot({...snapshotBase, revision: () => 8}, {id: FIXTURE_WORKFLOW});

		writeStatus({writePrivateAtomicJson, asyncRoot, id: FIXTURE_FINISHED, session: FIXTURE_SESSION, state: 'complete', startedAt: startedAt + 5});
		replay.writeCompletionReplay({
			resultsDir: resultsRoot, runId: FIXTURE_FINISHED, sessionId: FIXTURE_SESSION,
			completion: {runId: FIXTURE_FINISHED}, data: {summary: 'Synthetic final output for the fixture.'},
			now: startedAt + 5, ttlMs: 24 * 60 * 60 * 1000,
		});
		const inspectReply = inspect.buildInspectReply(
			{requestId: 'fixture-request-1', asyncId: FIXTURE_FINISHED},
			{state: {currentSessionId: FIXTURE_SESSION, asyncJobs: new Map(), foregroundControls: new Map(), foregroundRuns: new Map()},
				asyncDirRoot: asyncRoot, resultsDir: resultsRoot, readOnly: true, now: () => startedAt + 100},
		);

		const globalObject = {};
		const registration = {version: 1, register(provider) {
			globalObject.registered = provider;
			return () => { globalObject.released = true; };
		}};
		globalThis[Symbol.for(liveness.SESSION_LIVENESS_REGISTRY_KEY)] = registration;
		let busy = true;
		const lease = liveness.createSessionLivenessLease({
			signals: {isActive: () => busy},
		});
		try {
			lease.update({sessionId: FIXTURE_SESSION, sessionFile: '/home/user/.pi/sessions/fixture.jsonl'});
			const provider = globalObject.registered;
			const livenessFixture = {
				registryKey: liveness.SESSION_LIVENESS_REGISTRY_KEY,
				protocolVersion: liveness.SESSION_LIVENESS_PROTOCOL_VERSION,
				provider: {name: provider.name, sessionId: provider.sessionId, hasSessionFile: true},
				answers: {whileActive: provider.isActive()},
			};
			busy = false;
			livenessFixture.answers.afterSettle = provider.isActive();
			lease.release();
			livenessFixture.released = globalObject.released === true;
			delete globalThis[Symbol.for(liveness.SESSION_LIVENESS_REGISTRY_KEY)];

			return {
				'rpc-capabilities.json': {
					_comment: 'Synthetic. The host reads capabilities from subagents:rpc:v1:ready, not from a version guess.',
					version: 1,
					capabilities: {
						methods: ['ping', 'status', 'spawn', 'steer', 'interrupt', 'stop', 'resume', 'snapshot', 'inspect'],
						stop: true, stopAttempt: {version: 1},
						snapshot: {version: 1}, resultDelivery: {version: 1}, inspect: {version: 1},
						events: {delivery: ledgerModule.SUBAGENT_RPC_DELIVERY_EVENT},
					},
				},
				'task-snapshot.json': snapshotAll,
				'task-snapshot-filtered.json': snapshotFiltered,
				'delivery-ledger.json': {
					_comment: 'Synthetic. Repeated recovery reuses deliveryId; accepted only after a real receipt.',
					records, event: deliveryEvent, latestDeliveryId: second.deliveryId,
				},
				'inspect-reply.json': inspectReply,
				'session-liveness.json': livenessFixture,
			};
		} finally {
			lease.release();
			delete globalThis[Symbol.for(liveness.SESSION_LIVENESS_REGISTRY_KEY)];
		}
	} finally {
		cleanup();
		fs.rmSync(modules.root, {recursive: true, force: true});
	}
}

const outDir = process.argv[2];
if (outDir && process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const fixtures = await buildProtocolFixtures();
	const target = path.resolve(outDir);
	fs.mkdirSync(target, {recursive: true, mode: 0o700});
	for (const [name, payload] of Object.entries(fixtures)) {
		fs.writeFileSync(path.join(target, name), `${JSON.stringify(payload, null, 2)}\n`, {mode: 0o600});
	}
	console.log(JSON.stringify({wrote: Object.keys(fixtures), target}));
}
