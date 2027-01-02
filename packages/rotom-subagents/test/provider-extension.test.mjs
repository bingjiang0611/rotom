import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {createJiti} from 'jiti';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rotom-child-provider-')));
const repo = path.resolve(import.meta.dirname, '../../..');
const provider = path.join(repo, 'rotom/extensions/qoder/index.ts');
const keys = ['HOME', 'PI_CODING_AGENT_DIR', 'ROTOM_SUBAGENT_QODER_EXTENSION', 'ROTOM_QODER'];
const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = path.join(root, 'agent');
process.env.ROTOM_SUBAGENT_QODER_EXTENSION = provider;
delete process.env.ROTOM_QODER;
after(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  fs.rmSync(root, {recursive: true, force: true});
});
const jiti = createJiti(import.meta.url, {
  fsCache: false, moduleCache: false,
  alias: {'@earendil-works/pi-tui': path.join(repo, 'rotom/runtime/pi/node_modules/@earendil-works/pi-tui/dist/index.js')},
});
const {resolvePiLaunchToolPlan, projectLaunchResolvedChildExtensions, buildPiArgs} = await jiti.import('../src/runs/shared/pi-args.ts');
const {OWNER_LIFELINE_ENV} = await jiti.import('../src/runs/shared/owner-lifeline.ts');
const reviewer = {model: 'qoder/ultimate:high', tools: ['read', 'grep', 'find', 'ls'], extensions: [], agentName: 'reviewer'};

test('isolated reviewer inherits only its selected product provider and records it in launch identity', () => {
  const plan = resolvePiLaunchToolPlan(reviewer);
  assert.equal(plan.disableAmbientExtensions, true);
  assert.deepEqual(plan.effectiveToolAllowlist, reviewer.tools);
  assert.deepEqual(plan.configuredExtensions, []);
  assert.equal(plan.extensionArgs.length, 2);
  assert.equal(plan.extensionArgs[1], provider);
  const digest = 'sha256:' + createHash('sha256').update(provider).digest('hex').slice(0, 16);
  const identity = projectLaunchResolvedChildExtensions(plan);
  assert.ok(identity.runtime.includes(digest));
  assert.ok(identity.effective.includes(digest));
  assert.equal(resolvePiLaunchToolPlan({...reviewer, subagentOnlyExtensions: [provider]}).extensionArgs.filter(p => p === provider).length, 1);
  for (const model of [undefined, 'openai-codex/gpt-5.6-sol', 'custom/ultimate']) {
    assert.equal(resolvePiLaunchToolPlan({...reviewer, model}).extensionArgs.includes(provider), false);
  }
});

test('preflight binds inherited Qoder and explicit model overrides to the same launch plan', async () => {
  const {resolveSubagentLaunchContract} = await jiti.import('../src/api/preflight.ts');
  const input = {agent: 'reviewer', cwd: root, artifacts: false, parentModel: {provider: 'qoder', id: 'ultimate'}, availableModels: [{provider: 'qoder', id: 'ultimate'}]};
  const result = await resolveSubagentLaunchContract(input);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.contract.model, 'qoder/ultimate:high');
  assert.equal(result.contract.tools.disableAmbientExtensions, true);
  assert.ok(result.contract.tools.extensionArgs.includes(provider));
  const override = await resolveSubagentLaunchContract({...input, model: 'openai-codex/gpt-5.6-sol', availableModels: [...input.availableModels, {provider: 'openai-codex', id: 'gpt-5.6-sol'}]});
  assert.equal(override.ok, true, JSON.stringify(override));
  assert.equal(override.contract.tools.extensionArgs.includes(provider), false);
  const denied = await resolveSubagentLaunchContract({...input, capabilityCeiling: {version: 1, denyExtensions: true, sources: ['fixture']}});
  assert.equal(denied.ok, false);
  assert.match(denied.message, /provider extension.*disabled/);
});

test('Qoder opt-out and extension ceilings reject before child spawn without changing the model', () => {
  process.env.ROTOM_QODER = '0';
  assert.throws(() => resolvePiLaunchToolPlan(reviewer), /provider extension.*disabled/);
  delete process.env.ROTOM_QODER;
  const ceiling = {version: 1, denyExtensions: true, sources: ['fixture']};
  assert.throws(() => resolvePiLaunchToolPlan({...reviewer, capabilityCeiling: ceiling}), /provider extension.*disabled/);
  assert.throws(() => resolvePiLaunchToolPlan({...reviewer, inheritedCapabilityCeiling: ceiling}), /provider extension.*disabled/);
  assert.equal(resolvePiLaunchToolPlan({...reviewer, model: 'openai-codex/gpt-5.6-sol', capabilityCeiling: ceiling}).extensionArgs.length, 1);
});

test('provider paths must be absolute canonical files; standalone callers keep their extension configuration', () => {
  const alias = path.join(root, 'provider-link.ts');
  fs.symlinkSync(provider, alias);
  for (const value of ['relative.ts', root, alias]) {
    process.env.ROTOM_SUBAGENT_QODER_EXTENSION = value;
    assert.throws(() => resolvePiLaunchToolPlan(reviewer), /Invalid product Qoder extension path/);
  }
  process.env.ROTOM_SUBAGENT_QODER_EXTENSION = path.join(root, 'missing.ts');
  assert.throws(() => resolvePiLaunchToolPlan(reviewer), /ENOENT/);
  delete process.env.ROTOM_SUBAGENT_QODER_EXTENSION;
  assert.equal(resolvePiLaunchToolPlan(reviewer).extensionArgs.length, 1);
  assert.ok(resolvePiLaunchToolPlan({...reviewer, subagentOnlyExtensions: [provider]}).extensionArgs.includes(provider));
  process.env.ROTOM_SUBAGENT_QODER_EXTENSION = provider;
});

test('real child Pi loads the product Qoder provider with ambient extensions disabled, offline', {timeout: 60000}, async () => {
  const piRoot = path.join(repo, 'rotom/runtime/pi/node_modules/@earendil-works/pi-coding-agent');
  const manifest = JSON.parse(fs.readFileSync(path.join(piRoot, 'package.json')));
  const cli = path.join(piRoot, manifest.bin.pi);
  assert.ok(fs.statSync(cli).isFile());
  const machineId = randomUUID(), uid = 'fixture', org = '';
  const fingerprint = createHmac('sha256', machineId).update(JSON.stringify(['rotom-qoder-browser-v1', uid, org])).digest('hex');
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, {recursive: true});
  fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), JSON.stringify({qoder: {
    type: 'oauth', qoderAuthVersion: 1, access: 'fixture-access', refresh: 'fixture-refresh',
    expires: Date.now() + 3600000, refreshExpires: Date.now() + 86400000, machineId, uid, org,
    fingerprint,
  }}), {mode: 0o600});
  const guard = path.join(root, 'no-network.mjs');
  fs.writeFileSync(guard, "globalThis.fetch = () => { console.error('Network forbidden'); throw new Error('Network forbidden in provider launch regression'); };\n");
  const input = {...reviewer, baseArgs: ['--list-models', 'qoder'], task: '', deferTask: true, sessionEnabled: false, inheritProjectContext: false, inheritSkills: false};
  // Pi 1.5 shuts a managed child down during session_start when PI_SUBAGENT_CHILD=1
  // arrives without the fd 3 owner lifeline; a real launch always hands one over.
  const run = (built, input, env = {}) => {
    try {
      const result = spawnSync(process.execPath, ['--import', guard, cli, ...built.args], {
        cwd: root, encoding: 'utf8', timeout: 30000, input,
        ...(env[OWNER_LIFELINE_ENV] ? {stdio: ['pipe', 'pipe', 'pipe', 'pipe']} : {}),
        env: {PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, ...built.env, ...env, PI_OFFLINE: '1'},
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /Network forbidden|Failed to load extension/);
      return result;
    } finally { fs.rmSync(built.tempDir, {recursive: true, force: true}); }
  };
  const expectEmpty = built => {
    const {stdout} = run(built);
    assert.match(stdout, /^No models available\b/);
    assert.doesNotMatch(stdout, /^qoder\s+\S+/m);
  };

  const {FileModelsStore} = await import(path.join(piRoot, 'dist/core/models-store.js'));
  const {parseCatalog} = await import('../../../rotom/extensions/qoder/catalog.mjs');
  const {catalogModel} = await import('../../../rotom/extensions/qoder/model-catalog.mjs');
  const store = new FileModelsStore(path.join(process.env.PI_CODING_AGENT_DIR, 'models-store.json'));
  const supported = ['dfmodel', 'gmodel_latest', 'kmodel_latest', 'ultimate'];
  // Include obsolete and unreviewed entries in the on-disk metadata. The child
  // must revalidate the catalog for this account before showing any model.
  const saveCatalog = (scope, disabled) => {
    const metadata = {version: 1, assistant: [...supported, 'lite', 'performance', 'future-model'].map(key => ({
      key, display_name: key, source: 'system', enable: key !== disabled, format: 'openai', is_reasoning: true,
      thinking_config: {enabled: {efforts: {medium: {is_default: true}, high: {}}}},
    }))};
    const models = parseCatalog(metadata).filter(entry => entry.enabled).map(entry => catalogModel(entry));
    return store.write('qoder', {scope, checkedAt: Date.now(), models, metadata});
  };
  // Even a matching account catalog cannot provide Qoder without the extension.
  await saveCatalog(fingerprint);
  delete process.env.ROTOM_SUBAGENT_QODER_EXTENSION;
  expectEmpty(buildPiArgs(input));
  process.env.ROTOM_SUBAGENT_QODER_EXTENSION = provider;
  await store.delete('qoder');
  const built = buildPiArgs(input);
  assert.ok(built.args.includes('--no-extensions'));
  assert.equal(built.args[built.args.indexOf('--model') + 1], 'qoder/ultimate:high');
  assert.equal(built.args[built.args.indexOf('--tools') + 1], reviewer.tools.join(','));
  expectEmpty(built);
  await saveCatalog('a'.repeat(64));
  expectEmpty(buildPiArgs(input));

  // RPC waits for session_start to finish restoring the account catalog.
  // --list-models can read before the extension's asynchronous refresh settles.
  for (const disabled of ['dfmodel', undefined]) {
    await saveCatalog(fingerprint, disabled);
    const rpc = run(
      buildPiArgs({...input, baseArgs: ['--mode', 'rpc']}),
      '{"id":"list","type":"get_available_models"}\n{"id":"probe","type":"get_state"}\n',
      {[OWNER_LIFELINE_ENV]: '3'},
    );
    const events = rpc.stdout.trim().split('\n').map(line => JSON.parse(line));
    const list = events.find(event => event.id === 'list');
    assert.equal(list?.success, true);
    const listed = list.data.models.filter(model => model.provider === 'qoder').map(model => model.id).sort();
    assert.deepEqual(listed, supported.filter(id => id !== disabled));
    // The explicit high effort must survive even though the catalog defaults to medium.
    const state = events.find(event => event.id === 'probe');
    assert.equal(state?.success, true);
    assert.equal(state.data.model.provider, 'qoder');
    assert.equal(state.data.model.id, 'ultimate');
    assert.equal(state.data.thinkingLevel, 'high');
  }
});
