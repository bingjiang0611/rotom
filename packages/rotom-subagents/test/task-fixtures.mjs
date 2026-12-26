// Shared synthetic fixtures for task snapshot / RPC units. No model, child
// process or host is started; every path lives in one temp root.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {registerHooks} from 'node:module';
import {pathToFileURL} from 'node:url';
import {probePiVersion} from '../../../rotom/runtime/verify-pi-runtime.mjs';
import {snapshot} from '../scripts/source.mjs';

export const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rotom-task-rpc-')));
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
globalThis.fetch = () => { throw Error('Network forbidden in task RPC units'); };

export function cleanupFixtures() {
	hooks.deregister();
	globalThis.fetch = oldFetch;
	for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
	Object.assign(process.env, oldEnv);
}

export const {writePrivateAtomicJson} = await load('src/shared/atomic-json.ts');
const activeRunIndex = await load('src/runs/background/active-run-index.ts');
export const {updateActiveRunIndex, releaseActiveRunIndex} = activeRunIndex;
const terminalIndex = await load('src/runs/background/terminal-run-index.ts');
export const {readRecentTerminalRunIndex} = terminalIndex;
const taskSnapshot = await load('src/runs/background/task-snapshot.ts');
export const {buildTaskSnapshot, TaskSnapshotError} = taskSnapshot;
export const {createAsyncJobTracker} = await load('src/runs/background/async-job-tracker.ts');
export const {watchAsyncControlInbox} = await load('src/runs/background/control-channel.ts');
export const {recordWaitCompletion, collectWaitCompletions} = await load('src/runs/background/wait-completions.ts');
export const {writeAsyncResultFile} = await load('src/runs/background/result-files.ts');
const ledgerModule = await load('src/runs/background/delivery-ledger.ts');
export const {
	DeliveryLedger, createSessionRevisions, createSnapshotRevisionTracker,
	deliveryAttemptId, deliveryIdFor, readDeliveryRecords, SUBAGENT_RPC_DELIVERY_EVENT,
} = ledgerModule;
export const {buildInspectReply} = await load('src/runs/background/inspect-rpc.ts');
export const {writeCompletionReplay, completionReplayPath, completionArchivePath} = await load('src/runs/background/completion-replay.ts');
export const {createContinuationTracker, createSessionLivenessLease} = await load('src/runs/background/session-liveness.ts');
export const {registerSubagentRpcBridge, SUBAGENT_RPC_REQUEST_EVENT, SUBAGENT_RPC_REPLY_EVENT_PREFIX} = await load('src/extension/rpc.ts');

export const resultsRoot = path.join(root, 'results'), asyncRoot = path.join(root, 'async');
fs.mkdirSync(resultsRoot, {mode: 0o700});
fs.mkdirSync(asyncRoot, {mode: 0o700});

export function writeStatus({id = randomUUID(), session, state = 'running', mode = 'single', pid = process.pid, startedAt = Date.now(), steps, extra = {}}) {
	const dir = path.join(asyncRoot, id), statusPath = path.join(dir, 'status.json');
	fs.mkdirSync(dir, {recursive: true, mode: 0o700});
	const status = {runId: id, sessionId: session, mode, state, pid, startedAt, lastUpdate: startedAt, cwd: root, ...(steps ? {steps} : {}), ...extra};
	writePrivateAtomicJson(statusPath, status);
	return {id, dir, statusPath, status, save(next) { writePrivateAtomicJson(statusPath, {...status, ...next}); }};
}

export function markActive(id) {
	const dir = path.join(asyncRoot, '.active-runs');
	fs.mkdirSync(dir, {recursive: true, mode: 0o700});
	fs.writeFileSync(path.join(dir, id), '');
}

export function readState(file) {
	return {bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs};
}

export function assertUnchanged(file, before) {
	const now = readState(file);
	assertBytes(now.bytes, before.bytes);
	if (now.mtime !== before.mtime) throw new Error('read-only path must not rewrite the artifact');
}

function assertBytes(actual, expected) {
	if (!actual.equals(expected)) throw new Error('read-only path must not rewrite the artifact');
}

export function createBus() {
	const handlers = new Map(), emitted = [];
	return {
		emitted,
		on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
		emit(name, data) { emitted.push({name, data}); const fn = handlers.get(name); if (fn) fn(data); },
		repliesOf(requestId) { return emitted.filter((e) => e.name === `${SUBAGENT_RPC_REPLY_EVENT_PREFIX}${requestId}`); },
		async request(method, params, requestId = randomUUID()) {
			this.emit(SUBAGENT_RPC_REQUEST_EVENT, {version: 1, requestId, method, ...(params === undefined ? {} : {params})});
			for (let i = 0; i < 100; i++) {
				const reply = this.repliesOf(requestId).at(-1);
				if (reply) return reply.data;
				await new Promise((r) => setTimeout(r, 1));
			}
			throw Error(`no reply for ${method}`);
		},
	};
}

export function createContext(session) {
	return {cwd: root, hasUI: false, mode: 'print', sessionManager: {getSessionId: () => session, getSessionFile: () => null}};
}
