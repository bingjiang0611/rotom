import { QoderError } from './auth.mjs';

const fail = (code) => { throw new QoderError(code); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;

export function usageOnly(usage) {
  if (!record(usage) || !['prompt_tokens', 'completion_tokens', 'total_tokens'].every(k => nonnegative(usage[k]))) fail('invalid_usage');
  const result = Object.fromEntries(['prompt_tokens', 'completion_tokens', 'total_tokens'].map(k => [k, usage[k]]));
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (cached !== undefined) {
    if (!nonnegative(cached) || cached > usage.prompt_tokens) fail('invalid_usage');
    result.prompt_tokens_details = { cached_tokens: cached };
  }
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined) {
    if (!nonnegative(reasoning)) fail('invalid_usage');
    result.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return result;
}

export function emptyContextManagement(chunk) {
  if (Object.keys(chunk).some(key => !['created', 'extras', 'id', 'model', 'object'].includes(key))) return false;
  const extras = chunk.extras, context = extras?.context_management;
  return record(extras) && Object.keys(extras).length === 1
    && record(context) && Object.keys(context).length === 1
    && Array.isArray(context.applied_edits) && context.applied_edits.length === 0;
}

export function legacyTiming(value) {
  return record(value) && Object.keys(value).length === 3 && ['firstTokenDuration', 'totalDuration', 'serverDuration'].every(k => Number.isFinite(value[k]) && value[k] >= 0);
}

export function parseFrame(lines, onDiagnostic, allowLegacyEnvelope) {
  // Qoder may also wrap the literal SSE field prefix itself, not just JSON.
  // Restore only an exact literal data: prefix within this same frame, using
  // existing bytes. Never add a field prefix or cross a blank frame boundary.
  let prefix = '';
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    prefix += lines[i];
    if (prefix.startsWith('data:')) {
      if (i > 0) { lines = [prefix, ...lines.slice(i + 1)]; try { void Promise.resolve(onDiagnostic?.({ code: 'field_prefix_continuation', parts: i + 1 })).catch(() => {}); } catch { /* Metadata only. */ } }
      break;
    }
    if (!'data:'.startsWith(prefix)) break;
  }
  let data, joined = '', hasData = false, raw = false, fieldLike = 0, errorEvent = false;
  for (const line of lines) {
    if (line.startsWith('event:') && line.slice(6).trim() === 'error') {
      if (!hasData) fail('upstream_error_event');
      errorEvent = true;
    }
    if (line.startsWith('data:')) {
      const part = line.slice(5).replace(/^ /, '');
      data = hasData ? `${data}\n${part}` : part;
      // A raw continuation may literally begin with 'data:' inside a JSON
      // string. Standard SSE JSON wins whenever it is already valid.
      joined += hasData ? line : part;
      if (hasData) fieldLike++;
      hasData = true;
    } else {
      const field = line.startsWith(':') || /^(event|id|retry):/.test(line);
      if (!hasData) { if (!field) fail('unexpected_sse_field'); continue; }
      // Qoder wraps serialized JSON at arbitrary positions, including ':'
      // which looks like an SSE comment. Preserve those exact bytes. We only
      // remove physical line separators, never unescape text, add JSON syntax,
      // or join across frame boundaries.
      joined += line;
      if (field) fieldLike++; else raw = true;
    }
  }
  if (!hasData || (!raw && !fieldLike)) return data;
  let standardValid = false;
  try { JSON.parse(data); standardValid = true; } catch { /* Try bounded same-frame Qoder framing below. */ }
  if (standardValid || data === '[DONE]' || data.startsWith('[NOT_') || data.startsWith('[NOTIFICATIONS]')) {
    if (errorEvent) fail('upstream_error_event');
    if (raw) fail('unexpected_sse_field');
    return data;
  }
  let candidate;
  try { candidate = JSON.parse(joined); } catch { if (errorEvent) fail('upstream_error_event'); return data; }
  const legacy = allowLegacyEnvelope && record(candidate) && ((typeof candidate.body === 'string' && Number.isInteger(candidate.statusCodeValue)) || legacyTiming(candidate));
  if (!record(candidate) || (!Array.isArray(candidate.choices) && !legacy)) fail('nonstandard_content_frame');
  const usageOnlyFrame = candidate.choices?.length === 0 && record(candidate.usage);
  try { void Promise.resolve(onDiagnostic?.({ code: usageOnlyFrame ? 'usage_continuation' : 'frame_continuation', raw, fieldLike })).catch(() => {}); } catch { /* Metadata only, fail open. */ }
  return joined;
}
