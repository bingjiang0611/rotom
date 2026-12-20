import * as transcript from '../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, realpath, symlink, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv } from 'node:crypto';
import { readLocalAccessToken } from './auth.mjs';
import { CHAT_URL } from './transport.mjs';
import { createQoderProvider, MODEL } from './provider.mjs';
import { CATALOG_URL } from './catalog-auth.mjs';

async function authFixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'qoder-auth-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const machine = 'test-machine-id-012345678901234567890';
  const key = Buffer.from(machine.slice(0, 16));
  const set = async (data) => {
    const cipher = createCipheriv('aes-128-cbc', key, key);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]).toString('base64');
    await writeFile(join(dir, 'user'), encrypted, { mode: 0o600 });
  };
  await writeFile(join(dir, 'machine_id'), machine, { mode: 0o600 });
  await set({ uid: 'fixture-user', security_oauth_token: 'fixture-token', expire_time: 100000 });
  return { dir, set };
}

test('local credentials decrypt read-only, reject expired/malformed/symlink/public stores', async t => {
  const { dir, set } = await authFixture(t);
  const before = await readFile(join(dir, 'user'));
  assert.equal(await readLocalAccessToken({ authDir: dir, now: 0 }), 'fixture-token');
  assert.deepEqual(await readFile(join(dir, 'user')), before);
  await assert.rejects(readLocalAccessToken({ authDir: dir, now: 100000000 }), { code: 'credential_expired_login_with_qodercli' });
  await chmod(join(dir, 'user'), 0o644);
  await assert.rejects(readLocalAccessToken({ authDir: dir, now: 0 }), { code: 'credential_file_not_private' });
  await chmod(join(dir, 'user'), 0o600);
  await set({ security_oauth_token: 'PRIVATE\nBAD', expire_time: 100000 });
  await assert.rejects(readLocalAccessToken({ authDir: dir, now: 0 }), { code: 'credential_format_invalid' });
  await rm(join(dir, 'user')); await symlink(join(dir, 'machine_id'), join(dir, 'user'));
  await assert.rejects(readLocalAccessToken({ authDir: dir, now: 0 }), { code: 'credential_path_not_canonical' });
});

test('credential errors never include underlying contents or missing file paths', async t => {
  const { dir } = await authFixture(t);
  await writeFile(join(dir, 'user'), 'PRIVATE malformed credential');
  await assert.rejects(readLocalAccessToken({ authDir: dir, now: 0 }), error => !error.message.includes('PRIVATE') && !error.message.includes(dir));
  await assert.rejects(readLocalAccessToken({ authDir: 'relative' }), { code: 'credential_path_not_canonical' });
});

test('provider uses the native context budget for both stream APIs before dispatch', async () => {
  const context = { messages: [] }, offered = [], sent = [];
  const provider = await createQoderProvider({
    authMode: 'qodercli', piAI: { ...transcript, createProvider: p => p, lazyStream: (_m, setup) => setup() },
    clampMaxTokens(model, actualContext, cap) {
      assert.equal(model.contextWindow, 200000); assert.deepEqual(actualContext, { ...context, systemPrompt: '', tools: [] });
      offered.push(cap); return 7;
    },
    getCredential: async () => ({accessToken:'fixture',uid:'fixture',org:'',machineId:'fixture-machine',fingerprint:'a'.repeat(64)}),
    fetchImpl: async (url, init) => {
      if (url === CATALOG_URL) return Response.json({assistant:[{key:'gmodel_latest',display_name:'Fixture',source:'system',enable:true,format:'openai',is_vl:false,is_reasoning:true,max_input_tokens:200000}]});
      sent.push(JSON.parse(init.body).max_tokens); return new Response('', { status: 403 });
    },
  });
  await provider.refreshModels({allowNetwork:true,signal:new AbortController().signal,publish:async p=>{p.update?.();return true;}});
  const model = provider.getModels()[0];
  await assert.rejects(provider.api.streamSimple(model, context, { maxTokens: 99999 }), { code: 'http_403' });
  await assert.rejects(provider.api.stream(model, context, { maxTokens: 128 }), { code: 'http_403' });
  const aborted = await provider.api.streamSimple(model, context, { signal: AbortSignal.abort() });
  const events = []; for await (const event of aborted) events.push(event);
  assert.equal(events.at(-1).type, 'error'); assert.equal(events.at(-1).reason, 'aborted');
  assert.deepEqual(offered, [99999, 128]); assert.deepEqual(sent, [7, 7]);
});

test('provider owns a single dispatch without a fixed output cap and rejects endpoint overrides', async () => {
  let calls = 0, body;
  const provider = await createQoderProvider({
    authMode: 'qodercli', clampMaxTokens: (_m, _c, cap) => cap,
    piAI: { ...transcript, createProvider: p => p, lazyStream: (_m, setup) => setup() },
    getToken: async () => 'secret-fixture',
    getCredential: async () => ({accessToken:'fixture',uid:'fixture',org:'',machineId:'fixture-machine',fingerprint:'a'.repeat(64)}),
    fetchImpl: async (url, init) => {
      if (url === CATALOG_URL) return Response.json({assistant:[{key:'gmodel_latest',display_name:'Fixture',source:'system',enable:true,format:'openai',is_vl:false,is_reasoning:true,max_input_tokens:200000}]});
      calls++; body = JSON.parse(init.body); return new Response('', { status: 403 });
    },
  });
  await provider.refreshModels({allowNetwork:true,signal:new AbortController().signal,publish:async p=>{p.update?.();return true;}});
  const model = provider.getModels()[0];
  assert.equal((await provider.auth.apiKey.resolve()).auth.apiKey.includes('secret-fixture'), false);
  // maxRetries is not a transport concept here: exactly one dispatch. Only
  // the native context budget (injected above) bounds an explicit maxTokens.
  await assert.rejects(provider.api.streamSimple(model, { messages: [] }, { maxRetries: 9, maxTokens: 99999 }), { code: 'http_403' });
  assert.equal(calls, 1); assert.equal(body.max_tokens, 99999);
  for (const method of ['streamSimple', 'stream']) {
    // Resumed sessions may retain the former model metadata; it must not
    // silently reintroduce the retired default output limit.
    await assert.rejects(provider.api[method]({ ...model, maxTokens: 4096 }, { messages: [] }), { code: 'http_403' });
    assert.equal(Object.hasOwn(body, 'max_tokens'), false);
  }
  const beforeInvalid = calls;
  for (const maxTokens of [0, -1, 1.5, null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(provider.api.streamSimple(model, { messages: [] }, { maxTokens }), { code: 'request_limits_rejected' });
  }
  assert.equal(calls, beforeInvalid);
  await assert.rejects(provider.api.streamSimple({ ...model, baseUrl: 'https://example.invalid' }, { messages: [] }), { code: 'model_scope_rejected' });
  await assert.rejects(provider.api.streamSimple(model, { messages: [{ content: [{ type: 'image' }] }] }), { code: 'images_not_validated' });
  await assert.rejects(provider.api.streamSimple(model, { messages: [{ content: [{ type: 'thinking', thinking: 'fixture', thinkingSignature: 'opaque-fixture' }] }] }), { code: 'opaque_reasoning_replay_unsupported' });
  await assert.rejects(provider.api.streamSimple({ ...model, id: 'unvalidated-model' }, { messages: [] }), { code: 'model_scope_rejected' });
});