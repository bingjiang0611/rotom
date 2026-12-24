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

// Terminal upstream error frames carry a permanent account/auth/permission
// condition. Classification inspects only bounded wording and numeric status,
// never echoing the raw body; 5xx/unspecified frames stay retryable unless they
// carry an exact terminal code, so transient wording cannot brick a model.
const TERMINAL_FRAME_STATUS = new Map([[401, 'upstream_error_frame_401'], [402, 'upstream_error_frame_402'], [403, 'upstream_error_frame_403']]);
const FRAME_ERROR_CATEGORY_PATTERNS = [
  ['permission', /forbidden|permission[_ -]?denied|access[_ -]?denied/],
  ['quota', /balanceerror|balance[_ -]?error|insufficient[_ -]?quota|quota[_ -]?(?:exceeded|limit|exhausted)|billing|payment[_ -]?required|insufficient (?:balance|credit|credits|funds)|out of credits|no credits|credit balance|account (?:is )?suspended/],
  ['auth', /unauthori[sz]ed|unauthenticated|invalid[_ -]?api[_ -]?key|invalid api key|api key (?:invalid|expired)|authentication (?:required|failed|invalid|error)|credential[_ -]?expired|oauth_login_required|oauth_refresh_|token (?:invalid|expired)|account[_ -]changed/],
];
const TERMINAL_FRAME_CODE_PATTERNS = [
  ['quota', /\b(?:balanceerror|balance_error|insufficient_quota|quota_exceeded)\b/],
  ['auth', /\b(?:invalid_api_key|oauth_login_required|credential_expired)\b/],
];
const boundedErrorText = value => {
  if (typeof value === 'string') return value.slice(0, 8192).toLowerCase();
  if (!record(value)) return '';
  return ['code', 'error', 'errorCode', 'error_code', 'message', 'msg', 'name', 'type']
    .map(key => value[key]).filter(part => typeof part === 'string').join(' ').slice(0, 8192).toLowerCase();
};
const structuredErrorCodes = value => {
  if (!record(value)) return '';
  const nested = record(value.error) ? value.error : undefined;
  return [value.code, value.errorCode, value.error_code, value.name, value.type,
    nested?.code, nested?.errorCode, nested?.error_code, nested?.name, nested?.type]
    .filter(part => typeof part === 'string').join(' ').slice(0, 1024).toLowerCase();
};
const terminalCategoryResult = category => {
  if (category === 'quota') return { code: 'upstream_error_frame_quota', category };
  if (category === 'auth') return { code: 'upstream_error_frame_auth', category };
  if (category === 'permission') return { code: 'upstream_error_frame_permission', category };
  return undefined;
};
export const classifyErrorFrame = (status, /** @type {unknown} */ detail) => {
  const numeric = Number.isSafeInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  const terminalStatus = TERMINAL_FRAME_STATUS.get(numeric);
  if (terminalStatus) return { code: terminalStatus, category: numeric === 401 ? 'auth' : numeric === 402 ? 'quota' : 'permission' };
  const text = boundedErrorText(detail);
  const codes = structuredErrorCodes(detail);
  // 4xx frames may carry a clear account condition in their wording; 5xx and
  // missing-status frames only count exact structured terminal codes.
  if (numeric !== undefined && numeric >= 400 && numeric < 500) {
    const category = FRAME_ERROR_CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(text))?.[0];
    const result = terminalCategoryResult(category);
    if (result) return result;
  }
  for (const [category, pattern] of TERMINAL_FRAME_CODE_PATTERNS) {
    if (pattern.test(text) || pattern.test(codes)) return terminalCategoryResult(category);
  }
  return { code: 'upstream_error_frame' };
};
