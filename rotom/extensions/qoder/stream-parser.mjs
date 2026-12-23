import { QoderError } from './auth.mjs';
import { creditFields } from './credits.mjs';
import { QODER_REASONING_FORMAT, SONUS_REASONING_FORMAT, ULTIMATE_COSY_REASONING_FORMAT, reasoningItem, failOpaqueReasoning as failOpaque } from './capabilities.mjs';
import { usageOnly, emptyContextManagement, legacyTiming, parseFrame } from './stream-frames.mjs';

const encoder = new TextEncoder();
const fail = (code) => { throw new QoderError(code); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Terminal upstream error frames carry a permanent account/auth/permission
// condition. Classification inspects only bounded wording and numeric status,
// never echoing the raw body; transient/unspecified frames stay retryable.
const TERMINAL_FRAME_STATUS = new Map([[401, 'upstream_error_frame_401'], [402, 'upstream_error_frame_402'], [403, 'upstream_error_frame_403']]);
const FRAME_ERROR_CATEGORY_PATTERNS = [
  ['permission', /forbidden|permission[_ -]?denied|access[_ -]?denied/],
  ['quota', /balanceerror|balance[_ -]?error|insufficient[_ -]?quota|quota|billing|payment[_ -]?required|insufficient (?:balance|credit|credits|funds)|out of credits|no credits|credit balance|no suitable services|account (?:is )?suspended/],
  ['auth', /unauthori[sz]ed|unauthenticated|invalid[_ -]?api[_ -]?key|invalid api key|api key (?:invalid|expired)|authentication|credential[_ -]?expired|oauth_login_required|oauth_refresh_|token (?:invalid|expired)|account[_ -]changed/],
];
const boundedErrorText = value => {
  if (typeof value === 'string') return value.slice(0, 8192).toLowerCase();
  if (!record(value)) return '';
  return ['code', 'error', 'errorCode', 'error_code', 'message', 'msg', 'name', 'type']
    .map(key => value[key]).filter(part => typeof part === 'string').join(' ').slice(0, 8192).toLowerCase();
};
const classifyErrorFrame = (status, /** @type {unknown} */ detail) => {
  const numeric = Number.isSafeInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  const terminalStatus = TERMINAL_FRAME_STATUS.get(numeric);
  if (terminalStatus) return { code: terminalStatus, category: numeric === 401 ? 'auth' : numeric === 402 ? 'quota' : 'permission' };
  const text = boundedErrorText(detail);
  const category = FRAME_ERROR_CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0];
  if (category === 'quota') return { code: 'upstream_error_frame_quota', category };
  if (category === 'auth') return { code: 'upstream_error_frame_auth', category };
  if (category === 'permission') return { code: 'upstream_error_frame_permission', category };
  return { code: 'upstream_error_frame' };
};

// Terminal sentinel for the structured chunk stream. The service's own literal
// DONE marker stays inside the wire parser; downstream consumers must not infer
// termination from EOF, a usage frame, or a missing sentinel.
export const STREAM_DONE = Symbol('qoder-stream-done');

// Structured Qoder frame parser. This owns every Qoder-specific wire concern:
// field-prefix continuation, arbitrarily wrapped JSON, legacy COSY envelopes,
// metrics-only trailers, quota markers, tool-delta identity and opaque reasoning
// items. It yields validated chunk records plus STREAM_DONE, never SSE bytes, so
// the translator does not re-encode and re-parse a second OpenAI-shaped stream.
export async function* qoderChunks(body, { signal, toolNames = [], onDiagnostic, onCreditUsage, maxFrameBytes = 1024 * 1024, maxTotalBytes = 16 * 1024 * 1024, allowReasoning = false, allowOpaqueReasoning = false, allowLegacyEnvelope = false, allowLegacyMetricsDone = false, opaqueModelId = 'ultimate' } = {}) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const calls = new Map(), wireIndexes = new Map();
  const freeIndex = () => { let index = 0; while (calls.has(index)) index++; if (index >= 64) fail('invalid_tool_delta'); return index; };
  let buffer = '', lines = [], frameSize = 0, total = 0, finished = false, usageSeen = false, done = false, opaqueSeen = false, timingSeen = false;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  const checkCalls = () => {
    const ids = new Set();
    for (const call of calls.values()) {
      // Tool availability belongs to Pi's exact-name dispatcher: an unknown
      // name must become a tool_not_found result so the model can correct it,
      // not a fatal provider error. Keep identity and argument checks here.
      if (!call.id || ids.has(call.id) || !call.name) fail('invalid_tool_call');
      ids.add(call.id);
      // Pi's finished-tool contract treats omitted/blank arguments as {}.
      // Only that representation is normalized; malformed JSON is never repaired.
      let args, reason;
      try { args = JSON.parse(call.arguments.trim() ? call.arguments : '{}'); } catch { reason = 'invalid_json'; }
      if (!record(args)) {
        try { void Promise.resolve(onDiagnostic?.({ code: 'invalid_tool_arguments', reason: reason ?? 'non_object', argumentBytes: encoder.encode(call.arguments).length })).catch(() => {}); } catch { /* Structural metadata only; listener failures cannot replace validation. */ }
        fail('invalid_tool_arguments');
      }
    }
  };
  const convert = (data) => {
    if (data === undefined) return;
    // Legacy service appends one metrics-only trailer after the model's DONE.
    // No content, error, duplicate DONE or unrecognized trailer is discarded.
    if (done && allowLegacyEnvelope && !timingSeen) {
      let trailer; try { trailer = JSON.parse(data); } catch { /* Not a metrics trailer. */ }
      if (legacyTiming(trailer)) { timingSeen = true; return; }
    }
    if (done) fail('data_after_done');
    if (allowLegacyEnvelope && allowLegacyMetricsDone && !timingSeen) {
      let trailer; try { trailer = JSON.parse(data); } catch { /* Not a trailer. */ }
      // MiniMax/Sonus legacy protocols have no literal DONE. Their explicit
      // finish + usage + exact service trailer jointly prove completion; EOF
      // alone, partial tools, metrics without finish/usage, and later data do not.
      if (legacyTiming(trailer)) {
        if (!finished || !usageSeen) fail('incomplete_stream');
        checkCalls(); done = true; timingSeen = true; return STREAM_DONE;
      }
    }
    if (allowLegacyEnvelope && !data.startsWith('[')) {
      let envelope;
      try { envelope = JSON.parse(data); } catch { fail('invalid_sse_json'); }
      if (!record(envelope) || envelope.statusCodeValue !== 200) {
        const bodyText = typeof envelope?.body === 'string' ? envelope.body.toLowerCase() : '';
        const status = Number.isSafeInteger(envelope?.statusCodeValue) ? envelope.statusCodeValue : null;
        const classified = classifyErrorFrame(status, bodyText);
        try { void Promise.resolve(onDiagnostic?.({ code: 'legacy_error', status, categories: ['tool', 'content', 'null', 'reasoning', 'model', 'parameter', 'quota', 'permission', 'invalid'].filter(k => bodyText.includes(k)), terminalCode: classified.code })).catch(() => {}); } catch { /* Allowlisted metadata only. */ }
        fail(classified.code);
      }
      if (typeof envelope.body !== 'string') fail('invalid_legacy_envelope');
      data = envelope.body;
    }
    if (data === '[DONE]') {
      if (!finished || !usageSeen) fail('incomplete_stream');
      checkCalls(); done = true;
      return STREAM_DONE;
    }
    if (data === '[NOT_EXCEED_QUOTA]' || data.startsWith('[NOTIFICATIONS]')) return;
    if (data.startsWith('[EXCEED_QUOTA]')) fail('quota_exceeded');
    let chunk;
    try { chunk = JSON.parse(data); } catch (error) {
      // Structural counters only. Never expose JSON.parse's message: V8 may
      // include model text or account metadata in it.
      const parsedPosition = Number(error.message.match(/at position (\d+)(?: \(line \d+ column \d+\))?$/)?.[1] ?? -1);
      const position = Number.isSafeInteger(parsedPosition) && parsedPosition <= data.length ? parsedPosition : -1;
      const category = error.message.startsWith('Unterminated string') ? 'unterminated_string' : error.message.startsWith('Unexpected non-whitespace') ? 'trailing_data' : 'syntax';
      const fieldCounts = { data: 0, comment: 0, event: 0, id: 0, retry: 0, raw: 0 };
      for (const line of lines) fieldCounts[line.startsWith('data:') ? 'data' : line.startsWith(':') ? 'comment' : line.startsWith('event:') ? 'event' : line.startsWith('id:') ? 'id' : line.startsWith('retry:') ? 'retry' : 'raw']++;
      try { void Promise.resolve(onDiagnostic?.({ code: 'invalid_sse_json', bytes: encoder.encode(data).length, position, category, fieldCounts })).catch(() => {}); } catch { /* Optional diagnostics cannot change inference. */ }
      fail('invalid_sse_json');
    }
    if (!record(chunk) || chunk.error || (chunk.code !== undefined && chunk.code !== 0 && chunk.code !== 200)) {
      const status = Number.isSafeInteger(chunk?.code) ? chunk.code : Number.isSafeInteger(chunk?.status) ? chunk.status : null;
      const classified = classifyErrorFrame(status, chunk?.error ?? chunk?.error_code ?? chunk?.message ?? chunk?.msg);
      try { void Promise.resolve(onDiagnostic?.({ code: 'upstream_error_frame', status, hasError: Boolean(chunk?.error), terminalCode: classified.code })).catch(() => {}); } catch { /* Allowlisted metadata only. */ }
      fail(classified.code);
    }
    // Ultimate COSY emits this empty metadata frame between text and finish.
    // It carries no content or applied edits and is NOT terminal evidence.
    // Nonempty edits and unknown shapes remain unsupported rather than dropped.
    if (allowLegacyEnvelope && opaqueModelId === 'ultimate' && emptyContextManagement(chunk)) return;
    if (!Array.isArray(chunk.choices)) fail('invalid_choices');
    if (chunk.choices.length > 1) fail('multiple_choices_unsupported');
    const choices = chunk.choices.map(choice => {
      if (choice.index !== undefined && choice.index !== 0) fail('invalid_choice_index');
      // A refusal may omit delta and even precede later tool frames. Never
      // reinterpret that explicit refusal as a malformed delta or execute tools.
      if (choice.finish_reason === 'refusal') fail('model_refusal');
      // Observed Sonus/Ultimate COSY frames use function_call with modern
      // tool_calls deltas. Still require complete tools and validated EOF;
      // never reinterpret the direct HTTP route or legacy function_call deltas.
      if (allowLegacyEnvelope && ['smodel', 'ultimate'].includes(opaqueModelId) && choice.finish_reason === 'function_call') choice = { ...choice, finish_reason: 'tool_calls' };
      // Ultimate may omit delta on explicit text or tool-continuation terminals
      // when no opaque item is emitted. Preserve that absence; complete tool
      // arguments, usage and DONE are still required below, never synthesized.
      const delta = choice.delta === undefined && allowOpaqueReasoning && opaqueModelId === 'ultimate' && ['stop', 'tool_calls'].includes(choice.finish_reason) && !('message' in choice) ? {} : choice.delta;
      if (!record(delta)) fail('invalid_delta');
      // Preserve only supported model content, never raw_usage/account metadata.
      if (delta.reasoning_details || delta.reasoning_content_signature) failOpaque('unsupported_field', onDiagnostic);
      let opaque;
      if (delta.reasoning_item != null) {
        if (!allowReasoning || !allowOpaqueReasoning || opaqueSeen || finished) failOpaque(!allowReasoning ? 'reasoning_not_enabled' : !allowOpaqueReasoning ? 'opaque_not_enabled' : opaqueSeen ? 'duplicate_item' : 'item_after_finish', onDiagnostic);
        opaque = reasoningItem(delta.reasoning_item, opaqueModelId, allowLegacyEnvelope && opaqueModelId === 'ultimate' && Object.hasOwn(delta.reasoning_item, 'target_hash'), onDiagnostic); opaqueSeen = true;
      }
      if (delta.reasoning || delta.reasoning_text) fail('unsupported_reasoning_field');
      if (delta.reasoning_content && !allowReasoning) fail('reasoning_not_validated');
      const output = {};
      if (opaque) output.reasoning_details = [{ type: 'reasoning.encrypted', format: opaqueModelId === 'smodel' ? SONUS_REASONING_FORMAT : Object.hasOwn(opaque, 'target_hash') ? ULTIMATE_COSY_REASONING_FORMAT : QODER_REASONING_FORMAT, id: opaque.id, data: Object.hasOwn(opaque, 'target_hash') ? JSON.stringify(opaque) : opaque.encrypted_content }];
      for (const field of ['role', 'content', 'reasoning_content']) {
        if (delta[field] !== undefined && delta[field] !== null) {
          if (typeof delta[field] !== 'string') fail('invalid_delta');
          if (finished && delta[field] && field !== 'role') fail('content_after_finish');
          output[field] = delta[field];
        }
      }
      if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
        if (finished || !Array.isArray(delta.tool_calls)) fail('invalid_tool_delta');
        output.tool_calls = delta.tool_calls.map(t => {
          const wireIndex = t.index ?? 0;
          if (!Number.isSafeInteger(wireIndex) || wireIndex < 0 || wireIndex >= 64 || !record(t.function)) fail('invalid_tool_delta');
          if (t.type !== undefined && t.type !== 'function') fail('unsupported_tool_type');
          let index = wireIndexes.get(wireIndex);
          if (index === undefined) { index = calls.has(wireIndex) ? freeIndex() : wireIndex; wireIndexes.set(wireIndex, index); }
          let call = calls.get(index) ?? { id: '', name: '', arguments: '' };
          // Observed Ultimate batches restart index 0 for each serial tool,
          // including on the fixed COSY route after unwrapping its envelope.
          // Rebase only a new full, unique identity after a complete prior call
          // and with an explicit declared function name. Never concatenate IDs,
          // alias a correction, or guess an interleaved/unfinished call's owner.
          if (allowOpaqueReasoning && opaqueModelId === 'ultimate' && wireIndex === 0 && t.index === 0 && call.id && typeof t.id === 'string' && t.id && call.id !== t.id) {
            let args; try { args = JSON.parse(call.arguments.trim() ? call.arguments : '{}'); } catch { /* Incomplete predecessor: reject the identity change below. */ }
            if (record(args) && toolNames.includes(call.name) && toolNames.includes(t.function.name) && t.id.length <= 512 && !t.id.startsWith(call.id) && !call.id.startsWith(t.id) && ![...calls.values()].some(c => c.id === t.id)) {
              index = freeIndex(); wireIndexes.set(wireIndex, index); call = { id: '', name: '', arguments: '' };
            }
          }
          const out = { index, type: 'function', function: {} };
          if (t.id !== undefined && t.id !== '') {
            if (typeof t.id !== 'string' || t.id.length > 512 || (call.id && call.id !== t.id)) {
              let reason = 'changed';
              if (typeof t.id !== 'string') reason = 'non_string';
              else if (t.id.length > 512) reason = 'oversized';
              const diagnostic = { code: 'invalid_tool_id', reason, wireIndex };
              if (reason === 'changed') {
                // Describe identity/argument structure only; never emit IDs or arguments.
                diagnostic.relation = 'distinct';
                if (t.id.startsWith(call.id)) diagnostic.relation = 'extension';
                else if (call.id.startsWith(t.id) || call.id.endsWith(t.id)) diagnostic.relation = 'fragment';
                let previousArguments;
                try { previousArguments = JSON.parse(call.arguments.trim() ? call.arguments : '{}'); } catch { /* Partial JSON is not a complete tool argument object. */ }
                diagnostic.previousArgumentsComplete = record(previousArguments);
              }
              try { void Promise.resolve(onDiagnostic?.(diagnostic)).catch(() => {}); } catch { /* Optional metadata must not replace the validation error. */ }
              fail('invalid_tool_id');
            }
            call.id = out.id = t.id;
          }
          for (const field of ['name', 'arguments']) {
            if (t.function[field] !== undefined) {
              if (typeof t.function[field] !== 'string') fail('invalid_tool_delta');
              call[field] += t.function[field]; out.function[field] = t.function[field];
            }
          }
          if (call.name.length > 512 || call.arguments.length > maxFrameBytes) fail('tool_call_oversized');
          calls.set(index, call);
          return out;
        });
      }
      let finish = choice.finish_reason;
      if (finish !== undefined && finish !== null) {
        if (finished || !['stop', 'tool_calls', 'length'].includes(finish)) fail('invalid_finish_reason');
        finished = true;
        if (finish === 'length' && calls.size) fail('truncated_tool_call');
        if (finish === 'tool_calls' && !calls.size) fail('missing_tool_call');
        if (finish === 'stop' && calls.size) finish = 'tool_calls';
      }
      return { index: 0, delta: output, finish_reason: finish ?? null };
    });
    const normalized = { choices };
    for (const key of ['id', 'model', 'object', 'created']) if (chunk[key] !== undefined) normalized[key] = chunk[key];
    if (chunk.usage !== undefined && chunk.usage !== null) {
      normalized.usage = usageOnly(chunk.usage); usageSeen = true;
      try { void Promise.resolve(onCreditUsage?.(creditFields(chunk.usage))).catch(() => {}); } catch { /* Optional sanitized metering cannot break inference. */ }
    }
    return normalized;
  };
  try {
    for (;;) {
      if (signal?.aborted) fail('aborted');
      const next = await reader.read();
      if (signal?.aborted) fail('aborted');
      total += next.value?.byteLength ?? 0;
      if (total > maxTotalBytes) fail('stream_oversized');
      buffer += next.done ? decoder.decode() : decoder.decode(next.value, { stream: true });
      let index;
      while ((index = buffer.search(/[\r\n]/)) !== -1) {
        // A CR at the chunk boundary may still be followed by LF.
        if (buffer[index] === '\r' && index === buffer.length - 1 && !next.done) break;
        const width = buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1;
        const line = buffer.slice(0, index); buffer = buffer.slice(index + width);
        frameSize += encoder.encode(line).length;
        if (frameSize > maxFrameBytes) fail('frame_oversized');
        if (line === '') {
          if (lines.length) { const value = convert(parseFrame(lines, onDiagnostic, allowLegacyEnvelope)); if (value) yield value; }
          lines = []; frameSize = 0;
        } else lines.push(line);
      }
      if (encoder.encode(buffer).length + frameSize > maxFrameBytes) fail('frame_oversized');
      if (next.done) break;
    }
    if (buffer.trim() || lines.length || !done) fail('incomplete_stream');
  } catch (error) {
    if (error instanceof QoderError) throw error;
    if (!signal?.aborted) {
      try { void Promise.resolve(onDiagnostic?.({ code: 'transport_failure', phase: 'stream' })).catch(() => {}); } catch { /* Allowlisted metadata only. */ }
    }
    throw new QoderError(signal?.aborted ? 'aborted' : 'stream_failed');
  } finally {
    signal?.removeEventListener('abort', cancel);
    // A stalled underlying cancel must not stall terminal error delivery.
    cancel();
    reader.releaseLock();
  }
}

// Maintenance/compatibility view of the same validated stream, re-encoded as
// OpenAI-shaped SSE. The product translator consumes `qoderChunks` directly;
// this exists for wire probes and the frame-semantics regression suite, and adds
// no parsing, recovery or termination rule of its own.
export async function* normalizeSSE(body, options) {
  for await (const value of qoderChunks(body, options)) {
    yield value === STREAM_DONE ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(value)}\n\n`;
  }
}
