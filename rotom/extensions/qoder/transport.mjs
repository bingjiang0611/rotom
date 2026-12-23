import { randomUUID } from 'node:crypto';
import { QoderError } from './auth.mjs';
import { createCreditCollector } from './credits.mjs';
import { LEGACY_URL, LEGACY_MODEL_IDS, legacyBody, legacyHeaders } from './legacy.mjs';
import {
  BASE_URL, CHAT_URL, SUPPORTED_MODEL_IDS, REASONING_MODEL_IDS, SUPPORTED_MODEL_FORMATS, VERIFIED_THINKING_LEVELS,
  QODER_REASONING_FORMAT, SONUS_REASONING_FORMAT, ULTIMATE_COSY_REASONING_FORMAT,
  OPAQUE_MODEL_IDS, DEFAULT_CONTEXT_WINDOW, EXPANDED_INPUT_MODEL_IDS,
  MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW,
  inputCapabilities, imageByteLength, reasoningDetailsToItem, validateReasoningSignature, failOpaqueReasoning, abortable,
} from './capabilities.mjs';
import { STREAM_DONE, qoderChunks, normalizeSSE } from './stream-parser.mjs';

export {
  BASE_URL, CHAT_URL, SUPPORTED_MODEL_IDS, REASONING_MODEL_IDS, SUPPORTED_MODEL_FORMATS, VERIFIED_THINKING_LEVELS,
  QODER_REASONING_FORMAT, SONUS_REASONING_FORMAT, ULTIMATE_COSY_REASONING_FORMAT,
  OPAQUE_MODEL_IDS, DEFAULT_CONTEXT_WINDOW, EXPANDED_INPUT_MODEL_IDS,
  MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW,
  inputCapabilities, imageByteLength, reasoningDetailsToItem, validateReasoningSignature, failOpaqueReasoning, abortable,
  STREAM_DONE, qoderChunks, normalizeSSE,
};

const encoder = new TextEncoder();
const fail = (code) => { throw new QoderError(code); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Eager Qoder dispatch shared by the product translator and the SSE compat
// wrapper. Validates the request payload against the bound model contract,
// encodes the direct or COSY wire body, and performs the single HTTP dispatch
// with credential, metering, timeout and abort handling. Pre-stream failures
// (scope, auth, HTTP status, content type) reject synchronously; the returned
// `chunks` async iterable yields validated chunk records and surfaces
// stream-time failures. It never yields STREAM_DONE, so normal completion of
// `chunks` is itself proof of clean termination because qoderChunks fails
// closed on any incomplete or malformed stream ending.
// Same connect-phase rule as Pi's `connectFailureCause` (this module stays
// dependency-free): socket codes that only occur while connecting, or a proxy
// tunnel / TLS setup that failed before any request bytes were sent. undici
// nests these in `cause`, as an AggregateError for multi-address connects.
const UNSENT_CONNECT_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT']);
const UNSENT_CONNECT_ERROR_MESSAGE = /before secure TLS connection was established|when HTTP Tunneling/;
function neverSent(error) {
  let current = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (UNSENT_CONNECT_ERROR_CODES.has(current.code) || UNSENT_CONNECT_ERROR_MESSAGE.test(current.message)) return true;
    current = current.cause ?? (current instanceof AggregateError ? current.errors[0] : undefined);
  }
  return false;
}

export async function openQoderStream({ payload, getToken, getLegacyCredential, legacyModel, fetchImpl = globalThis.fetch, modelId = 'gmodel_latest', sessionId = randomUUID(), onDiagnostic, onMetering, onResponse, reasoningMode, signal } = {}) {
  // Models.json, onPayload and SDK overrides must never redirect credentials.
  const input = inputCapabilities(legacyModel?.id === modelId ? legacyModel : undefined);
  if (signal?.aborted) fail('aborted');
  if (!SUPPORTED_MODEL_IDS.includes(modelId) || !record(payload) || payload.model !== modelId || !Array.isArray(payload.messages) || payload.stream !== true) fail('request_scope_rejected');
  if (['custom_model', 'model_config', 'provider', 'patches', 'thinking', 'reasoning', 'chat_template_kwargs', 'chat_template_args'].some(key => payload[key] !== undefined)) fail('request_scope_rejected');
  // Revalidate after Pi onPayload hooks: unsupported modalities must not be
  // silently dropped or sent using overrides of the registered model contract.
  for (const m of payload.messages) {
    if (!record(m)) fail('images_not_validated');
    if (Object.keys(m).some(k => !['role', 'content', 'name', 'tool_call_id', 'tool_calls', 'reasoning_content', 'reasoning_details', 'reasoning_item', 'reasoning_content_signature'].includes(k))) fail('request_scope_rejected');
    if (m.content == null || typeof m.content === 'string') continue;
    if (!Array.isArray(m.content)) fail('images_not_validated');
    for (const c of m.content) {
      if (record(c) && c.type === 'text' && typeof c.text === 'string' && Object.keys(c).every(k => ['type', 'text'].includes(k))) continue;
      if (!input.images || legacyModel?.id !== modelId || m.role !== 'user') fail('images_not_validated');
      if (!record(c) || c.type !== 'image_url' || Object.keys(c).some(k => !['type', 'image_url'].includes(k)) || !record(c.image_url) || Object.keys(c.image_url).some(k => !['url', 'detail'].includes(k)) || c.image_url.detail !== undefined && c.image_url.detail !== 'auto') fail('invalid_image');
      const match = typeof c.image_url.url === 'string' && c.image_url.url.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) fail('invalid_image');
      imageByteLength(match[2], match[1]);
    }
  }
  const allowReasoning = REASONING_MODEL_IDS.includes(modelId);
  payload.messages = payload.messages.map(m => {
    // Raw replay overrides are rejected; only the explicit Pi signature
    // contract is converted back to the original two-field server item.
    if (m.reasoning_item != null || m.reasoning_content_signature != null) failOpaqueReasoning('raw_replay_override', onDiagnostic);
    if (m.reasoning_details == null) return m;
    if (!OPAQUE_MODEL_IDS.includes(modelId) || m.role !== 'assistant') failOpaqueReasoning('unsupported_role_or_model', onDiagnostic);
    const { reasoning_details, ...message } = m;
    if (!LEGACY_MODEL_IDS.includes(modelId) && Array.isArray(reasoning_details) && reasoning_details.some(d => d?.format === ULTIMATE_COSY_REASONING_FORMAT)) failOpaqueReasoning('cosy_format_requires_legacy', onDiagnostic);
    return { ...message, reasoning_item: reasoningDetailsToItem(reasoning_details, modelId, onDiagnostic) };
  });
  if (reasoningMode !== undefined) {
    if (!record(reasoningMode) || Object.keys(reasoningMode).sort().join(',') !== 'effort,enabled' || typeof reasoningMode.enabled !== 'boolean' || reasoningMode.enabled !== (reasoningMode.effort !== 'none') || !VERIFIED_THINKING_LEVELS[modelId]?.includes(reasoningMode.effort === 'none' ? 'off' : reasoningMode.effort)) fail('reasoning_mode_rejected');
    // This request-local mode was selected against the bound catalog BEFORE
    // native serialization. Hooks cannot substitute a different valid effort.
    if (payload.reasoning_effort !== reasoningMode.effort || payload.enable_thinking !== undefined && payload.enable_thinking !== reasoningMode.enabled) fail('reasoning_mode_rejected');
    if (payload.messages.some(m => m.reasoning_content != null && (m.role !== 'assistant' || typeof m.reasoning_content !== 'string'))) fail('reasoning_mode_rejected');
    payload.enable_thinking = reasoningMode.enabled;
  } else if (allowReasoning) {
    if (payload.enable_thinking === false || payload.reasoning_effort != null) fail('reasoning_mode_rejected');
    if (payload.messages.some(m => m.reasoning_content != null && (m.role !== 'assistant' || typeof m.reasoning_content !== 'string'))) fail('reasoning_mode_rejected');
    payload.enable_thinking = true;
    delete payload.reasoning_effort;
  } else {
    if (payload.enable_thinking === true || (payload.reasoning_effort != null && payload.reasoning_effort !== 'none') || payload.messages.some(m => m.reasoning_content)) fail('reasoning_not_validated');
    payload.enable_thinking = false;
    payload.reasoning_effort = 'none';
  }
  if (payload.tools !== undefined && (!Array.isArray(payload.tools) || payload.tools.some(t => !record(t) || t.type !== 'function' || !record(t.function) || typeof t.function.name !== 'string'))) fail('request_scope_rejected');
  const maxTokens = payload.max_tokens;
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) fail('request_limits_rejected');
  const requestId = randomUUID();
  payload.metadata = { context: { request_id: requestId, request_set_id: requestId, session_id: sessionId, task_id: 'common', client_type: 'rotom' } };
  const legacy = LEGACY_MODEL_IDS.includes(modelId) || legacyModel?.source === 'organization';
  const wireBody = legacy ? legacyBody(payload, legacyModel, requestId, sessionId, reasoningMode, input) : JSON.stringify(payload);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const cleanup = () => signal?.removeEventListener('abort', abort);
  const meter = createCreditCollector(); let dispatchStarted = false, meterFinished = false;
  const report = outcome => {
    if (!dispatchStarted || meterFinished) return; meterFinished = true;
    try { void Promise.resolve(onMetering?.({ modelId, requestId, ...meter.finish(outcome) })).catch(() => {}); } catch { /* Metadata only, no retry or effect on inference. */ }
  };
  let response;
  try {
    if (controller.signal.aborted) fail('aborted');
    const token = await abortable(getToken, controller.signal);
    if (controller.signal.aborted) fail('aborted');
    let headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream', 'User-Agent': 'rotom-qoder/1.0', 'X-Request-ID': requestId, 'X-Session-ID': sessionId };
    if (legacy) {
      // Request-local credential captured by the same bound token lookup;
      // never consult a mutable current-user record after authentication.
      const credential = getLegacyCredential?.();
      if (credential?.accessToken !== token) fail('legacy_auth_unavailable');
      headers = legacyHeaders(credential, wireBody, modelId, legacyModel);
    }
    response = await abortable(async () => {
      dispatchStarted = true;
      const result = await fetchImpl(legacy ? LEGACY_URL : CHAT_URL, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers,
        body: wireBody,
      });
      if (controller.signal.aborted) { void result.body?.cancel().catch(() => {}); fail('aborted'); }
      return result;
    }, controller.signal);
    // Response-header timing for observability (status only matters there); the
    // body is untouched, so this cannot alter the stream.
    await onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      fail(`http_${response.status}`);
    }
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) { void response.body?.cancel().catch(() => {}); fail('invalid_content_type'); }
  } catch (error) {
    report(controller.signal.aborted ? 'aborted' : 'error'); cleanup();
    if (error instanceof QoderError) throw error;
    if (!controller.signal.aborted) {
      try { void Promise.resolve(onDiagnostic?.({ code: 'transport_failure', phase: 'request' })).catch(() => {}); } catch { /* Allowlisted metadata only. */ }
    }
    // Only failures that prove the request never left this machine (offline,
    // DNS, refused/unroutable connect) become connection_failed, which Pi waits
    // out without a retry limit. A reset after the body was sent may already be
    // billed upstream, so it stays the generic, non-retried request_failed.
    const unreachable = dispatchStarted && neverSent(error);
    throw new QoderError(controller.signal.aborted ? 'aborted' : unreachable ? 'connection_failed' : 'request_failed');
  }
  const frames = qoderChunks(response.body, { signal: controller.signal, onDiagnostic, onCreditUsage: usage => meter.observe(usage), allowReasoning: allowReasoning && reasoningMode?.enabled !== false, allowOpaqueReasoning: OPAQUE_MODEL_IDS.includes(modelId), opaqueModelId: modelId, allowLegacyEnvelope: legacy, allowLegacyMetricsDone: ['mmodel', 'smodel', 'ultimate'].includes(modelId), toolNames: (payload.tools ?? []).map(t => t.function?.name) });
  async function* chunks() {
    try {
      // STREAM_DONE is swallowed: downstream consumers treat normal completion
      // of this generator as the clean-termination signal, and any trailing
      // data after DONE makes qoderChunks throw before we ever finish here.
      for await (const value of frames) { if (value !== STREAM_DONE) yield value; }
      report('complete');
    } catch (error) {
      report(controller.signal.aborted ? 'aborted' : 'error');
      if (error instanceof QoderError) throw error;
      throw new QoderError(controller.signal.aborted ? 'aborted' : 'request_failed');
    } finally {
      controller.abort();
      try { await frames.return?.(); } catch { /* reader already settled */ }
      cleanup();
      if (!meterFinished) report('aborted');
    }
  }
  return { chunks: chunks(), requestId, controller };
}

// Thin fetch-compatible wrapper: probes and regression tests exercise the wire
// contract through fetch(url, init) and expect DONE-terminated SSE. Pre-stream
// failures reject the returned promise; stream-time failures surface while the
// caller reads the body, matching the original transport behavior.
export function createQoderFetch(options = {}) {
  const { modelId = 'gmodel_latest', legacyModel } = options;
  return async (url, init) => {
    // Models.json, onPayload and SDK overrides must never redirect credentials.
    const input = inputCapabilities(legacyModel?.id === modelId ? legacyModel : undefined);
    if (init?.signal?.aborted) fail('aborted');
    const inboundLimit = (input.contextLength > 32000 ? 12 : 2) * 1024 * 1024;
    if (String(url) !== CHAT_URL || init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string' || (!input.images && Buffer.byteLength(init.body) > inboundLimit)) fail('request_scope_rejected');
    let payload;
    try { payload = JSON.parse(init.body); } catch { fail('invalid_request'); }
    const { chunks } = await openQoderStream({ ...options, payload, signal: init.signal });
    const iterator = chunks[Symbol.asyncIterator]();
    const stream = new ReadableStream({
      async pull(out) {
        try {
          const next = await iterator.next();
          if (next.done) { out.enqueue(encoder.encode('data: [DONE]\n\n')); out.close(); return; }
          out.enqueue(encoder.encode(`data: ${JSON.stringify(next.value)}\n\n`));
        } catch (error) { out.error(error); }
      },
      async cancel() { try { await iterator.return?.(); } catch { /* already settled */ } },
    });
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
  };
}
