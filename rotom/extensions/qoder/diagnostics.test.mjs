import assert from 'node:assert/strict';
import test from 'node:test';
import { qoderDiagnosticAttributes, qoderErrorAttributes } from './diagnostics.mjs';

test('Qoder diagnostic producer keeps only exact metadata enums and finite counts', () => {
  const raw = { code: 'invalid_tool_id', reason: 'changed', relation: 'PRIVATE_BODY', wireIndex: 65, previousArgumentsComplete: 'PRIVATE_BODY', secret: 'PRIVATE_BODY' };
  assert.deepEqual(qoderDiagnosticAttributes(raw), { 'pi.ai.qoder.diagnostic_code': 'invalid_tool_id', 'pi.ai.qoder.tool_id_reason': 'changed' });
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'PRIVATE_BODY', error: 'PRIVATE_BODY' }), {});
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'invalid_tool_arguments', reason: 'PRIVATE_BODY', argumentBytes: Infinity }), { 'pi.ai.qoder.diagnostic_code': 'invalid_tool_arguments' });
  assert.equal(qoderDiagnosticAttributes({ code: 'upstream_error_frame', status: 0 })['pi.ai.error.category'], undefined);
  assert.equal(qoderErrorAttributes('Qoder: request_failed')['pi.ai.error.category'], 'network');
  for (const code of ['request_failed_before_output', 'stream_failed_before_output']) {
    assert.deepEqual(qoderErrorAttributes(`Qoder: ${code}`), { 'pi.ai.qoder.error_code': 'transport_failure', 'pi.ai.error.category': 'network' });
  }
  assert.equal(qoderErrorAttributes('Qoder: model_refusal')['pi.ai.qoder.error_code'], 'model_refusal');
  assert.doesNotMatch(JSON.stringify(qoderErrorAttributes('PRIVATE_BODY')), /PRIVATE_BODY/);
});

test('opaque reasoning diagnostics keep only allowlisted reasons', () => {
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'opaque_reasoning_replay_unsupported', reason: 'encrypted_content_oversized', data: 'PRIVATE_BODY' }), {
    'pi.ai.qoder.diagnostic_code': 'opaque_reasoning_replay_unsupported',
    'pi.ai.qoder.opaque_reasoning_reason': 'encrypted_content_oversized',
  });
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'opaque_reasoning_replay_unsupported', reason: 'PRIVATE_BODY' }), {
    'pi.ai.qoder.diagnostic_code': 'opaque_reasoning_replay_unsupported',
  });
});

test('an image budget report is a bounded count, never image content', () => {
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'request_images_omitted', images: 4, bytes: 8192, data: 'PRIVATE_BODY' }), { 'pi.ai.qoder.diagnostic_code': 'request_images_omitted', 'pi.ai.qoder.images_omitted': 4, 'pi.ai.qoder.image_bytes_omitted': 8192 });
  assert.deepEqual(qoderDiagnosticAttributes({ code: 'request_images_omitted', images: -1, bytes: 1.5 }), { 'pi.ai.qoder.diagnostic_code': 'request_images_omitted' });
});
