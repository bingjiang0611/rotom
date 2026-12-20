import * as transcript from '../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createQoderProvider } from './provider.mjs';
import { CATALOG_URL } from './catalog-auth.mjs';
import { CHAT_URL, QODER_REASONING_FORMAT, SONUS_REASONING_FORMAT } from './transport.mjs';
import { LEGACY_URL, LEGACY_MODEL_IDS } from './legacy.mjs';
import { decodeProbeBody } from '../../../experiments/qoder-provider/probe-wire.mjs';

const opaque = [{ type: 'reasoning.encrypted', format: QODER_REASONING_FORMAT, id: 'own-id', data: 'own-ciphertext' }];
const assistant = (patch = {}) => ({ role: 'assistant', provider: 'qoder', model: 'ultimate', api: 'qoder', stopReason: 'toolUse',
  content: [{ type: 'thinking', thinking: '', thinkingSignature: JSON.stringify(opaque) }, { type: 'text', text: 'Visible answer' }, { type: 'toolCall', id: 'call_history', name: 'probe', arguments: { n: 7 } }], ...patch });
const result = { role: 'toolResult', toolCallId: 'call_history', toolName: 'probe', content: [{ type: 'text', text: 'Saved result' }], isError: false };
function freeze(value) { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
async function fixture(id = 'ultimate') {
  const wires = []; let reads = 0;
  const p = await createQoderProvider({ authMode: 'qodercli', clampMaxTokens: (_m, _c, cap) => cap, piAI: { ...transcript, createProvider: x => x, lazyStream: (_m, fn) => fn() },
    getCredential: async () => { reads++; return { accessToken: 'fixture', uid: 'fixture', org: '', machineId: 'fixture-machine', fingerprint: 'a'.repeat(64) }; },
    fetchImpl: async (url, init) => {
      if (url === CATALOG_URL) return Response.json({ assistant: [{ key: id, display_name: 'Fixture', source: 'system', enable: true, format: 'openai', max_input_tokens: 200000 }] });
      const legacy = LEGACY_MODEL_IDS.includes(id);
      assert.equal(url, legacy ? LEGACY_URL : CHAT_URL);
      wires.push(legacy ? decodeProbeBody(init.body) : JSON.parse(init.body));
      return new Response('', { status: 403 });
    },
  });
  await p.refreshModels({ allowNetwork: true, signal: new AbortController().signal, publish: async p => { p.update?.(); return true; } }); reads = 0;
  const model = p.getModels()[0];
  return { wires, reads: () => reads, run: (messages, options = {}, method = 'streamSimple') => p.api[method](model, { messages }, options) };
}

test('native transcript replays prompt sections and tool additions/removals before Qoder dispatch', async () => {
  const f = await fixture('gmodel_latest');
  const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} } });
  const messages = freeze([
    { role: 'system', content: 'Base instructions', toolsAdded: [tool('removed')], sections: { policy: 'old policy' }, timestamp: 0 },
    { role: 'user', content: 'A fixture request', timestamp: 1 },
    { role: 'system', content: 'Added instructions', toolsRemoved: [{ name: 'removed' }], toolsAdded: [tool('current')], sections: { policy: 'new policy' }, timestamp: 2 },
  ]);
  const original = JSON.stringify(messages);
  await assert.rejects(f.run(messages), { code: 'http_403' });
  const wire = f.wires[0];
  assert.deepEqual(wire.tools.map(tool => tool.function.name), ['current']);
  assert.equal(wire.messages.filter(message => message.role === 'system').length, 1);
  const prompt = wire.messages.find(message => message.role === 'system').content;
  assert.match(prompt, /Base instructions/); assert.match(prompt, /Added instructions/); assert.match(prompt, /new policy/); assert.doesNotMatch(prompt, /old policy/);
  assert.equal(JSON.stringify(messages), original);
});

for (const id of ['ultimate', 'kmodel_latest', 'dfmodel']) for (const source of [{ provider: 'foreign' }, { model: 'smodel' }, { api: 'other-api' }]) test(`${id}: foreign identity ${Object.keys(source)[0]} strips opaque/tool signatures without editing history`, async () => {
  const f = await fixture(id);
  const prior = assistant(source);
  prior.content[0].thinkingSignature = 'FOREIGN_OPAQUE_NOT_JSON';
  prior.content[2].thoughtSignature = 'FOREIGN_TOOL_SIGNATURE';
  prior.content.push({ type: 'thinking', thinking: 'Visible reasoning', thinkingSignature: 'FOREIGN_SIGNED_REASONING' }, { type: 'thinking', thinking: 'FOREIGN_REDACTED', redacted: true, thinkingSignature: 'FOREIGN_REDACTED_SIGNATURE' });
  const messages = freeze([prior, structuredClone(result)]), original = JSON.stringify(messages);
  await assert.rejects(f.run(messages), { code: 'http_403' });
  assert.equal(f.wires.length, 1); assert.equal(f.reads(), 1); assert.equal(JSON.stringify(messages), original);
  const wire = f.wires[0], text = JSON.stringify(wire);
  assert.doesNotMatch(text, /FOREIGN_|Visible reasoning|reasoning_item|reasoning_details|reasoning_content|thoughtSignature|thinkingSignature/);
  const sent = wire.messages.find(m => m.role === 'assistant');
  assert.equal(sent.content, 'Visible answer', 'foreign thinking is dropped, not sent as visible text');
  assert.deepEqual(sent.tool_calls, [{ id: 'call_history', type: 'function', function: { name: 'probe', arguments: '{"n":7}' } }]);
  assert.equal(wire.messages.find(m => m.role === 'tool').tool_call_id, 'call_history');
  assert.equal(wire.messages.find(m => m.role === 'tool').content, 'Saved result');
});

for (const method of ['streamSimple', 'stream']) test(`${method}: mixed foreign and own opaque history preserves only own signature verbatim`, async () => {
  const f = await fixture();
  const foreign = assistant({ provider: 'foreign', stopReason: 'stop', content: [{ type: 'thinking', thinking: '', thinkingSignature: 'FOREIGN_SECRET' }, { type: 'text', text: 'Earlier answer' }] });
  const own = assistant(), messages = freeze([foreign, own, structuredClone(result)]), before = JSON.stringify(messages);
  await assert.rejects(f.run(messages, {}, method), { code: 'http_403' });
  assert.equal(JSON.stringify(messages), before);
  const sent = f.wires[0].messages.filter(m => m.role === 'assistant');
  assert.equal(sent[0].reasoning_item, undefined);
  assert.deepEqual(sent[1].reasoning_item, { id: 'own-id', encrypted_content: 'own-ciphertext' });
  assert.doesNotMatch(JSON.stringify(f.wires), /FOREIGN_SECRET/);
});

test('OpenAI Responses handoff compacts pipe-delimited tool IDs and keeps result pairing', async () => {
  const f = await fixture();
  const callId = 'call_w8rZ1w1D2GVU32ux6LgoTtzA';
  const firstId = `${callId}|fc_00dee2ba93c7a93e016aa64a02594487d2998ed2dec050c6ca`;
  const secondId = `${callId}|fc_00dee2ba93c7a93e016aa64a02595c87d2beb24491688c4f72`;
  const prior = assistant({
    provider: 'openai-codex', model: 'gpt-5.6-sol', api: 'openai-codex-responses',
    content: [
      { type: 'toolCall', id: firstId, name: 'probe', arguments: { n: 1 } },
      { type: 'toolCall', id: secondId, name: 'probe', arguments: { n: 2 } },
    ],
  });
  const messages = freeze([
    prior,
    { ...structuredClone(result), toolCallId: firstId },
    { ...structuredClone(result), toolCallId: secondId },
  ]);
  const before = JSON.stringify(messages);
  await assert.rejects(f.run(messages), { code: 'http_403' });
  assert.equal(JSON.stringify(messages), before);
  const sent = f.wires[0].messages.find(m => m.role === 'assistant');
  const ids = sent.tool_calls.map(call => call.id);
  assert.equal(new Set(ids).size, 2);
  for (const id of ids) assert.match(id, /^[a-zA-Z0-9_-]{1,40}$/);
  assert.deepEqual(f.wires[0].messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ids);
});

test('same-model Qoder tool IDs remain opaque during replay', async () => {
  const f = await fixture();
  const ownId = 'qoder|opaque-service-id';
  await assert.rejects(f.run([assistant({ content: [{ type: 'toolCall', id: ownId, name: 'probe', arguments: {} }] }), { ...result, toolCallId: ownId }]), { code: 'http_403' });
  assert.equal(f.wires[0].messages.find(m => m.role === 'assistant').tool_calls[0].id, ownId);
  assert.equal(f.wires[0].messages.find(m => m.role === 'tool').tool_call_id, ownId);
});

for (const content of [
  [{ type: 'thinking', thinking: '', thinkingSignature: 'INVALID' }],
  [{ type: 'thinking', thinking: '', thinkingSignature: JSON.stringify([{ ...opaque[0], format: SONUS_REASONING_FORMAT }]) }],
  [{ type: 'toolCall', id: 'call_history', name: 'probe', arguments: {}, thoughtSignature: 'UNSUPPORTED' }],
]) test('same-model malformed, foreign-format or tool signatures still fail before credentials and dispatch', async () => {
  const f = await fixture(); await assert.rejects(f.run([assistant({ content })]), { code: 'opaque_reasoning_replay_unsupported' });
  assert.equal(f.reads(), 0); assert.equal(f.wires.length, 0);
});

for (const role of ['user', 'toolResult']) test(`${role}: signed thinking is not eligible for foreign-assistant conversion`, async () => {
  const f = await fixture();
  await assert.rejects(f.run([{ ...assistant({ provider: 'foreign' }), role }]), { code: 'opaque_reasoning_replay_unsupported' });
  assert.equal(f.reads(), 0); assert.equal(f.wires.length, 0);
});

test('foreign signature conversion does not bypass image or post-hook wire gates', async () => {
  const f = await fixture();
  const prior = assistant({ provider: 'foreign' });
  prior.content.push({ type: 'image', mimeType: 'image/png', data: 'invalid' });
  await assert.rejects(f.run([prior]), { code: 'images_not_validated' });
  await assert.rejects(f.run([assistant({ provider: 'foreign' }), result], { onPayload(payload) {
    payload.messages.find(m => m.role === 'assistant').reasoning_details = [{ ...opaque[0], format: 'foreign-format' }];
  } }), { code: 'opaque_reasoning_replay_unsupported' });
  assert.equal(f.reads(), 0); assert.equal(f.wires.length, 0);
});
