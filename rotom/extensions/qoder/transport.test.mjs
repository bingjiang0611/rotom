import * as transcript from '../../runtime/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, realpath, symlink, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCipheriv } from 'node:crypto';
import { readLocalAccessToken } from './auth.mjs';
import { CHAT_URL, normalizeSSE, createQoderFetch } from './transport.mjs';
import { createQoderProvider, MODEL } from './provider.mjs';
import { CATALOG_URL } from './catalog-auth.mjs';

const encoder = new TextEncoder();
const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 2 } };
const chunk = (delta, finish = null) => ({ id: 'fixture', object: 'chat.completion.chunk', model: 'gmodel_latest', choices: [{ index: 0, delta, finish_reason: finish }] });
const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const ending = frame({ choices: [], usage }) + 'data: [DONE]\n\n';
function body(text, split = 1) {
  const bytes = encoder.encode(text); let offset = 0;
  return new ReadableStream({ pull(out) { if (offset === bytes.length) return out.close(); out.enqueue(bytes.subarray(offset, offset += Math.min(split, bytes.length - offset))); } });
}
async function normalized(text, options) {
  const result = [];
  for await (const line of normalizeSSE(body(text), options)) result.push(line);
  return result.join('');
}
const toolDelta = { tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'echo', arguments: '{"nonce":"ok"}' } }] };

test('UTF-8/chunk splits, CRLF, comments and usage metadata allowlist', async () => {
  const input = ': heartbeat\r\n\r\n' + frame(chunk({ content: '你好🌱' })).replaceAll('\n', '\r\n') + frame(chunk({}, 'stop')) + frame({ choices: [], usage, raw_usage: { account: 'DO_NOT_FORWARD' } }) + 'data: [DONE]\n\n';
  const output = await normalized(input);
  assert.match(output, /你好🌱/); assert.doesNotMatch(output, /raw_usage|DO_NOT_FORWARD/);
  assert.match(output, /cached_tokens/);
});

test('Qoder raw usage line continuation (inside a JSON key)', async () => {
  const json = JSON.stringify({ choices: [], raw_usage: { private_account: 'discard' }, usage });
  const at = json.indexOf('private_account') + 5;
  const output = await normalized(frame(chunk({}, 'stop')) + `data: ${json.slice(0, at)}\n${json.slice(at)}\n\n` + 'data: [DONE]\n\n');
  assert.match(output, /total_tokens/); assert.doesNotMatch(output, /private|discard/);
});

test('standard multiline SSE data is preserved', async () => {
  const output = await normalized('data: {"choices":[],\ndata: "usage":' + JSON.stringify(usage) + '}\n\n' + frame(chunk({}, 'stop')) + 'data: [DONE]\n\n');
  assert.match(output, /prompt_tokens/);
});

test('tool call plus upstream stop becomes tool_calls without executing anything', async () => {
  const output = await normalized(frame(chunk(toolDelta)) + frame(chunk({}, 'stop')) + ending, { toolNames: ['echo'] });
  assert.match(output, /"finish_reason":"tool_calls"/);
});

for (const [label, input, code] of [
  ['missing finish', ending, 'incomplete_stream'],
  ['missing usage', frame(chunk({}, 'stop')) + 'data: [DONE]\n\n', 'incomplete_stream'],
  ['missing done', frame(chunk({}, 'stop')) + frame({ choices: [], usage }), 'incomplete_stream'],
  ['partial JSON', 'data: {"choices":\n\n', 'invalid_sse_json'],
  ['error body', 'event: error\ndata: PRIVATE_ERROR_TEXT\n\n', 'upstream_error_event'],
  ['error chunk', frame({ error: { message: 'PRIVATE_ERROR_TEXT' } }), 'upstream_error_frame'],
  ['quota', 'data: [EXCEED_QUOTA]PRIVATE_ERROR_TEXT\n\n', 'quota_exceeded'],
  ['unknown stop', frame(chunk({}, 'mystery')), 'invalid_finish_reason'],
  ['bad usage', frame({ choices: [], usage: { ...usage, prompt_tokens: -1 } }), 'invalid_usage'],
]) {
  test(`fail closed: ${label}`, async () => {
    await assert.rejects(normalized(input), error => error.code === code && !error.message.includes('PRIVATE_ERROR_TEXT'));
  });
}

test('explicit refusal is an error before missing delta or later tool calls can be interpreted', async () => {
  for (const allowLegacyEnvelope of [false, true]) {
    const emit = value => frame(allowLegacyEnvelope ? { statusCodeValue: 200, body: JSON.stringify(value) } : value);
    for (const delta of [undefined, {}, { content: 'PRIVATE_REFUSAL_TEXT' }, toolDelta]) {
      const choice = { index: 0, finish_reason: 'refusal', ...(delta === undefined ? {} : { delta }) };
      const wire = emit({ choices: [choice] }) + emit(chunk(toolDelta)) + emit(chunk({}, 'tool_calls')) + emit({ choices: [], usage }) + 'data: [DONE]\n\n';
      const emitted = [];
      await assert.rejects(async () => {
        for await (const value of normalizeSSE(body(wire), { allowLegacyEnvelope, allowOpaqueReasoning: true, opaqueModelId: 'ultimate', toolNames: ['echo'] })) emitted.push(value);
      }, { code: 'model_refusal', message: 'Qoder: model_refusal' });
      assert.deepEqual(emitted, []);
    }
  }
});

test('empty IDs on continuation deltas do not replace an established ID', async () => {
  const start = structuredClone(toolDelta); start.tool_calls[0].function.arguments = '{"nonce":';
  const continuation = { tool_calls: [{ index: 0, id: '', function: { name: '', arguments: '"ok"}' } }] };
  const output = await normalized(frame(chunk(start)) + frame(chunk(continuation)) + frame(chunk({}, 'stop')) + ending, { toolNames: ['echo'] });
  assert.match(output, /"finish_reason":"tool_calls"/);
  const changed = structuredClone(continuation); changed.tool_calls[0].id = 'changed-id';
  await assert.rejects(normalized(frame(chunk(start)) + frame(chunk(changed)), { toolNames: ['echo'] }), { code: 'invalid_tool_id' });
});

test('invalid tool IDs emit only structural diagnostics without weakening validation', async () => {
  const opts = { toolNames: ['echo'], allowOpaqueReasoning: true, opaqueModelId: 'ultimate' };
  const initialId = 'PRIVATE_TOOL_ID';
  const cases = [
    [null, '{"private":"PRIVATE_ARGS"}', 'echo', '', { reason: 'non_string' }],
    ['x'.repeat(513), '', 'echo', '', { reason: 'oversized' }],
    ['PRIVATE_DIFFERENT_ID', '{"private":', '', '"PRIVATE_ARGS"}', { reason: 'changed', relation: 'distinct', previousArgumentsComplete: false }],
    [initialId + '_EXTENSION', '{}', 'echo', '{}', { reason: 'changed', relation: 'extension', previousArgumentsComplete: true }],
    ['PRIVATE_', '{}', 'echo', '{}', { reason: 'changed', relation: 'fragment', previousArgumentsComplete: true }],
    ['TOOL_ID', '{}', '', '{}', { reason: 'changed', relation: 'fragment', previousArgumentsComplete: true }],
    ['PRIVATE_DIFFERENT_ID', '[]', 'echo', '{}', { reason: 'changed', relation: 'distinct', previousArgumentsComplete: false }],
    // A complete predecessor still cannot be rebased without an explicit declared name.
    ['PRIVATE_DIFFERENT_ID', '{}', '', '{}', { reason: 'changed', relation: 'distinct', previousArgumentsComplete: true }],
  ];
  for (const [id, previousArgs, name, args, expected] of cases) {
    const start = { tool_calls: [{ index: 0, id: initialId, function: { name: 'echo', arguments: previousArgs } }] };
    const next = { tool_calls: [{ index: 0, id, function: { name, arguments: args } }] };
    const diagnostics = [];
    await assert.rejects(normalized(frame(chunk(start)) + frame(chunk(next)), { ...opts, onDiagnostic: d => diagnostics.push(d) }), { code: 'invalid_tool_id' });
    assert.deepEqual(diagnostics, [{ code: 'invalid_tool_id', ...expected, wireIndex: 0 }]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE|TOOL_ID/);
  }
  const diagnostics = [];
  await normalized(frame(chunk(toolDelta)) + frame(chunk({}, 'tool_calls')) + ending, { ...opts, onDiagnostic: d => diagnostics.push(d) });
  assert.deepEqual(diagnostics, []);
  const changed = structuredClone(toolDelta); changed.tool_calls[0].id = null;
  for (const onDiagnostic of [() => { throw new Error('PRIVATE_LISTENER'); }, async () => { throw new Error('PRIVATE_LISTENER'); }]) {
    await assert.rejects(normalized(frame(chunk(changed)), { ...opts, onDiagnostic }), { code: 'invalid_tool_id' });
  }
});

test('missing tool IDs or names remain fatal even though unknown names can be corrected', async () => {
  for (const field of ['id', 'name']) {
    for (const value of [undefined, '']) {
      const delta = structuredClone(toolDelta);
      const call = delta.tool_calls[0];
      if (field === 'id') call.id = value;
      else call.function.name = value;
      await assert.rejects(normalized(frame(chunk(delta)) + frame(chunk({}, 'stop')) + ending, { toolNames: ['echo'] }), { code: 'invalid_tool_call' });
    }
  }
});

test('invalid tool JSON, truncation, duplicate IDs, and unknown tool type are blocked', async () => {
  const bad = structuredClone(toolDelta); bad.tool_calls[0].function.arguments = '{';
  await assert.rejects(normalized(frame(chunk(bad)) + frame(chunk({}, 'stop')) + ending, { toolNames: ['echo'] }), { code: 'invalid_tool_arguments' });
  await assert.rejects(normalized(frame(chunk(toolDelta)) + frame(chunk({}, 'length')) + ending, { toolNames: ['echo'] }), { code: 'truncated_tool_call' });
  const dup = structuredClone(toolDelta); dup.tool_calls.push({ ...dup.tool_calls[0], index: 1 });
  await assert.rejects(normalized(frame(chunk(dup)) + frame(chunk({}, 'stop')) + ending, { toolNames: ['echo'] }), { code: 'invalid_tool_call' });
  const custom = structuredClone(toolDelta); custom.tool_calls[0].type = 'custom';
  await assert.rejects(normalized(frame(chunk(custom))), { code: 'unsupported_tool_type' });
});

test('quota notifications are dropped, but never replace terminal evidence', async () => {
  const output = await normalized('data: [NOTIFICATIONS]PRIVATE\n\ndata: [NOT_EXCEED_QUOTA]\n\n' + frame(chunk({}, 'stop')) + ending);
  assert.doesNotMatch(output, /PRIVATE|NOTIFICATIONS/);
});

test('frame/total output bounds', async () => {
  await assert.rejects(normalized('data: ' + 'x'.repeat(80), { maxFrameBytes: 32 }), { code: 'frame_oversized' });
  await assert.rejects(normalized('data: ' + 'x'.repeat(80), { maxTotalBytes: 32 }), { code: 'stream_oversized' });
});

test('abort unblocks an idle reader and cancels it', async () => {
  const controller = new AbortController(); let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const it = normalizeSSE(stream, { signal: controller.signal });
  const next = it.next(); controller.abort();
  await assert.rejects(next, { code: 'aborted' }); assert.equal(cancelled, true);
});

const request = () => ({ method: 'POST', body: JSON.stringify({ model: 'gmodel_latest', messages: [], stream: true }) });
test('only fixed endpoint receives token; inbound headers/metadata are not forwarded', async () => {
  let calls = 0;
  const fetch = createQoderFetch({ getToken: async () => 'fixture-token', fetchImpl: async (url, init) => {
    calls++; assert.equal(url, CHAT_URL); assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer fixture-token'); assert.equal(init.headers['x-untrusted'], undefined);
    assert.equal(JSON.parse(init.body).metadata.context.client_type, 'rotom');
    return new Response(body(frame(chunk({}, 'stop')) + ending), { headers: { 'content-type': 'text/event-stream' } });
  } });
  await assert.rejects(fetch('https://example.invalid/chat/completions', request()), { code: 'request_scope_rejected' });
  assert.equal(calls, 0);
  const response = await fetch(CHAT_URL, { ...request(), headers: { 'x-untrusted': 'not-forwarded' } });
  assert.match(await response.text(), /total_tokens/); assert.equal(calls, 1);
});

test('HTTP failures are sanitized, never retried, never refresh credentials', async () => {
  let calls = 0, authCalls = 0;
  const fetch = createQoderFetch({ getToken: async () => { authCalls++; return 'fixture-token'; }, fetchImpl: async () => { calls++; return new Response('PRIVATE_ERROR_TEXT', { status: 401 }); } });
  await assert.rejects(fetch(CHAT_URL, request()), { code: 'http_401' });
  assert.equal(calls, 1); assert.equal(authCalls, 1);
});

test('network failures emit only a stable phase classification', async () => {
  const diagnostics = [];
  const fetch = createQoderFetch({
    getToken: async () => 'fixture-token',
    fetchImpl: async () => { throw new Error('PRIVATE network detail'); },
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  await assert.rejects(fetch(CHAT_URL, request()), { code: 'request_failed' });
  assert.deepEqual(diagnostics, [{ code: 'transport_failure', phase: 'request' }]);
  assert.equal(JSON.stringify(diagnostics).includes('PRIVATE'), false);
});

test('only failures that prove the request was never sent become connection_failed', async () => {
  const failing = cause => createQoderFetch({ getToken: async () => 'fixture-token', fetchImpl: async () => { throw new TypeError('fetch failed', { cause }); } });
  for (const cause of [Object.assign(new Error('dns'), { code: 'ENOTFOUND' }), new AggregateError([Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })]), Object.assign(new Error('Client network socket disconnected before secure TLS connection was established'), { code: 'ECONNRESET' })]) {
    await assert.rejects(failing(cause)(CHAT_URL, request()), { code: 'connection_failed', message: 'Qoder: connection_failed' });
  }
  // A reset may follow an already-sent (and billed) request: never auto-retried.
  for (const cause of [Object.assign(new Error('reset'), { code: 'ECONNRESET' }), undefined]) {
    await assert.rejects(failing(cause)(CHAT_URL, request()), { code: 'request_failed' });
  }
});

test('response headers are reported once before the body is consumed', async () => {
  const seen = [];
  const fetch = createQoderFetch({
    getToken: async () => 'fixture-token',
    onResponse: response => seen.push(response),
    fetchImpl: async () => new Response(body(frame(chunk({ content: 'ok' })) + frame(chunk({}, 'stop')) + ending, 64), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  });
  const response = await fetch(CHAT_URL, request());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].status, 200);
  assert.equal(seen[0].headers['content-type'], 'text/event-stream');
  assert.match(await response.text(), /ok/);
});

test('a token lookup failure is never classified as a connection failure', async () => {
  const fetch = createQoderFetch({ getToken: async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) }); }, fetchImpl: () => assert.fail('network') });
  await assert.rejects(fetch(CHAT_URL, request()), { code: 'request_failed' });
});

test('post-hook output budgets must be positive safe integers when provided', async () => {
  const fetch = createQoderFetch({ getToken: () => assert.fail('auth called'), fetchImpl: () => assert.fail('network called') });
  for (const max_tokens of [-1, 0, 1.5, null, '4096', Number.MAX_SAFE_INTEGER + 1]) {
    const init = request(); init.body = JSON.stringify({ ...JSON.parse(init.body), max_tokens });
    await assert.rejects(fetch(CHAT_URL, init), { code: 'request_limits_rejected' });
  }
});

test('pre-abort performs neither credential reads nor network requests', async () => {
  const fetch = createQoderFetch({ getToken: () => assert.fail('auth called'), fetchImpl: () => assert.fail('network called') });
  await assert.rejects(fetch(CHAT_URL, { ...request(), signal: AbortSignal.abort() }), { code: 'aborted' });
});

test('legacy timeout options do not terminate an idle response', { timeout: 1000 }, async () => {
  const controller = new AbortController();
  const fetch = createQoderFetch({ getToken: async () => 'fixture-token', timeoutMs: 20, fetchImpl: async () => new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }) });
  const response = await fetch(CHAT_URL, { ...request(), signal: controller.signal });
  const outcome = response.text().then(value => ({ status: 'fulfilled', value }), error => ({ status: 'rejected', error }));
  await new Promise(resolve => setTimeout(resolve, 40));
  const pending = Symbol('pending');
  assert.equal(await Promise.race([outcome, Promise.resolve(pending)]), pending);
  controller.abort();
  const result = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.error.code, 'aborted');
});

