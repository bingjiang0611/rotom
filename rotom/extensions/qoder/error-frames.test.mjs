import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSSE, qoderChunks } from './stream-parser.mjs';
import { buildQoderPayload } from './messages.mjs';
import { qoderDiagnosticAttributes, qoderErrorAttributes } from './diagnostics.mjs';
import { QODER_REASONING_FORMAT } from './transport.mjs';

const encoder = new TextEncoder();
const frame = obj => `data: ${JSON.stringify(obj)}\n\n`;
function body(text, split = 1) {
  const bytes = encoder.encode(text); let offset = 0;
  return new ReadableStream({ pull(out) { if (offset === bytes.length) return out.close(); out.enqueue(bytes.subarray(offset, offset += Math.min(split, bytes.length - offset))); } });
}
async function failure(text, options) {
  const diagnostics = [];
  const onDiagnostic = diagnostic => { diagnostics.push(diagnostic); };
  try {
    for await (const _ of normalizeSSE(body(text), { ...options, onDiagnostic })) void _;
  } catch (error) {
    return { error, diagnostics };
  }
  throw new Error('expected stream failure');
}

const terminalCases = [
  ['HTTP 403 frame status', { code: 403, error: { message: 'PRIVATE_BODY_403' } }, 'upstream_error_frame_403'],
  ['HTTP 402 frame status', { code: 402, error: { message: 'PRIVATE_BODY_402' } }, 'upstream_error_frame_402'],
  ['HTTP 401 frame status', { code: 401, error: { message: 'PRIVATE_BODY_401' } }, 'upstream_error_frame_401'],
  ['BalanceError wording', { error: { message: '[There are no suitable services.] PRIVATE_BODY BalanceError' } }, 'upstream_error_frame_quota'],
  ['insufficient_quota code', { error: { code: 'insufficient_quota', message: 'PRIVATE_BODY' } }, 'upstream_error_frame_quota'],
  ['quota marker text (4xx)', { code: 400, error: { message: 'quota exceeded PRIVATE_BODY' } }, 'upstream_error_frame_quota'],
  ['auth code', { error: { code: 'invalid_api_key', message: 'PRIVATE_BODY' } }, 'upstream_error_frame_auth'],
  ['auth wording (4xx)', { code: 400, error: { message: 'Unauthorized PRIVATE_BODY' } }, 'upstream_error_frame_auth'],
  ['permission wording (4xx)', { code: 400, error: { message: 'permission denied PRIVATE_BODY' } }, 'upstream_error_frame_permission'],
  ['boolean error with quota message', { error: true, message: 'insufficient_quota PRIVATE_BODY' }, 'upstream_error_frame_quota'],
  ['boolean error with auth message', { error: true, message: 'invalid_api_key PRIVATE_BODY' }, 'upstream_error_frame_auth'],
];

test('"no suitable services" alone is not classified as terminal quota', async () => {
  const { error, diagnostics } = await failure(frame({ error: { message: '[There are no suitable services.] PRIVATE_BODY' } }));
  assert.equal(error.code, 'upstream_error_frame');
  assert.equal(diagnostics.at(-1).terminalCode, 'upstream_error_frame');
});

for (const [label, payload, expected] of terminalCases) {
  test(`terminal error frame: ${label} -> ${expected}`, async () => {
    const { error, diagnostics } = await failure(frame(payload));
    assert.equal(error.code, expected);
    assert.equal(error.message, `Qoder: ${expected}`);
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_BODY/);
    assert.equal(diagnostics.at(-1).terminalCode, expected);
  });
}

for (const [label, payload] of [
  ['unspecified error frame', { error: { message: 'PRIVATE_BODY' } }],
  ['transient 503 frame', { code: 503, error: { message: 'PRIVATE_BODY downstream unavailable' } }],
  ['transient 500 frame', { code: 500, error: { message: 'PRIVATE_BODY internal_error' } }],
  ['transient 500 mentioning quota', { code: 500, error: { message: 'PRIVATE_BODY quota exceeded' } }],
  ['transient 500 mentioning authentication', { code: 500, error: { message: 'authentication service unavailable PRIVATE_BODY' } }],
  ['transient 500 mentioning billing', { code: 500, error: { message: 'PRIVATE_BODY billing service restarted' } }],
  ['missing status mentioning quota', { error: { message: 'quota exceeded PRIVATE_BODY' } }],
  ['missing status mentioning authentication', { error: { message: 'authentication service unavailable PRIVATE_BODY' } }],
  ['missing status Unauthorized wording', { error: { message: 'Unauthorized PRIVATE_BODY' } }],
  ['missing status permission wording', { error: { message: 'permission denied PRIVATE_BODY' } }],
  ['boolean error with unspecified message', { error: true, message: 'PRIVATE_BODY' }],
]) {
  test(`transient/unspecified error frame stays retryable: ${label}`, async () => {
    const { error, diagnostics } = await failure(frame(payload));
    assert.equal(error.code, 'upstream_error_frame');
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_BODY/);
    assert.equal(diagnostics.at(-1).terminalCode, 'upstream_error_frame');
  });
}

test('legacy envelope classifies terminal statuses and never exposes the body', async () => {
  const options = { allowLegacyEnvelope: true };
  for (const [status, expected] of [[403, 'upstream_error_frame_403'], [401, 'upstream_error_frame_401'], [402, 'upstream_error_frame_402']]) {
    const { error, diagnostics } = await failure(frame({ statusCodeValue: status, body: 'PRIVATE_LEGACY_BODY' }), options);
    assert.equal(error.code, expected);
    assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_LEGACY_BODY/);
  }
  const transient = await failure(frame({ statusCodeValue: 503, body: 'PRIVATE_LEGACY_BODY' }), options);
  assert.equal(transient.error.code, 'upstream_error_frame');
  const quota = await failure(frame({ statusCodeValue: 500, body: 'PRIVATE_LEGACY_BODY BalanceError' }), options);
  assert.equal(quota.error.code, 'upstream_error_frame_quota');
  const wordingOnly = await failure(frame({ statusCodeValue: 500, body: 'PRIVATE_LEGACY_BODY quota exceeded' }), options);
  assert.equal(wordingOnly.error.code, 'upstream_error_frame');
});

test('EXCEED_QUOTA sentinel remains its own terminal code', async () => {
  const { error } = await failure('data: [EXCEED_QUOTA]PRIVATE_BODY\n\n');
  assert.equal(error.code, 'quota_exceeded');
  assert.doesNotMatch(error.message, /PRIVATE_BODY/);
});

test('structured diagnostics classify terminal frames and stay privacy-safe', () => {
  assert.deepEqual(qoderErrorAttributes('Qoder: upstream_error_frame_403'), {
    'pi.ai.qoder.error_code': 'upstream_error_frame_403', 'pi.ai.error.category': 'http', 'pi.ai.error.http_status': 403,
  });
  assert.deepEqual(qoderErrorAttributes('Qoder: upstream_error_frame_quota'), {
    'pi.ai.qoder.error_code': 'upstream_error_frame_quota', 'pi.ai.error.category': 'quota',
  });
  assert.equal(qoderErrorAttributes('Qoder: http_402')['pi.ai.qoder.error_code'], 'http_402');
  assert.equal(qoderErrorAttributes('Qoder: quota_exceeded')['pi.ai.error.category'], 'quota');
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'upstream_error_frame', status: 403, hasError: true, terminalCode: 'upstream_error_frame_403' }), {
    'pi.ai.qoder.diagnostic_code': 'upstream_error_frame', 'pi.ai.qoder.frame_status_code': 403,
    'pi.ai.error.category': 'http', 'pi.ai.error.http_status': 403, 'pi.ai.qoder.frame_has_error': true,
    'pi.ai.qoder.error_code': 'upstream_error_frame_403',
  });
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'foreign_reasoning_stripped', reasoningBlocks: 2, toolSignatures: 1, data: 'PRIVATE_BODY' }), {
    'pi.ai.qoder.diagnostic_code': 'foreign_reasoning_stripped', 'pi.ai.qoder.foreign_reasoning_blocks': 2, 'pi.ai.qoder.foreign_tool_signatures': 1,
  });
});

test('foreign opaque reasoning is stripped with a bounded counter while same-model opaque signature stays verbatim', () => {
  const model = { id: 'ultimate', api: 'qoder', provider: 'qoder', input: ['text'] };
  const ownDetail = { type: 'reasoning.encrypted', format: QODER_REASONING_FORMAT, id: 'own-id', data: 'own-ciphertext' };
  const messages = [
    {
      role: 'assistant', provider: 'foreign', api: 'foreign-api', model: 'foreign-model', stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: 'FOREIGN_OPAQUE' },
        { type: 'text', text: 'Earlier foreign answer' },
      ],
    },
    {
      role: 'assistant', provider: 'qoder', api: 'qoder', model: 'ultimate', stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify([ownDetail]) },
        { type: 'text', text: 'Own answer' },
      ],
    },
  ];
  const before = JSON.stringify(messages);
  const notes = [];
  const payload = buildQoderPayload(model, { messages }, { onForeignReasoningStripped: note => notes.push(note) });
  assert.deepEqual(notes, [{ reasoningBlocks: 1, toolSignatures: 0 }]);
  assert.equal(JSON.stringify(messages), before, 'persisted history is never edited');
  const sent = payload.messages.filter(message => message.role === 'assistant');
  assert.equal(sent[0].reasoning_details, undefined);
  assert.equal(sent[0].reasoning_content, undefined);
  assert.deepEqual(sent[1].reasoning_details, [ownDetail]);
});

test('chunk parser emits terminal code lazily as soon as the frame arrives', async () => {
  let seen = 0;
  try {
    for await (const _ of qoderChunks(body(frame({ code: 403, error: { message: 'PRIVATE' } })), { onDiagnostic: () => { seen++; } })) void _;
    assert.fail('expected terminal frame');
  } catch (error) {
    assert.equal(error.code, 'upstream_error_frame_403');
  }
  assert.equal(seen, 1);
});
