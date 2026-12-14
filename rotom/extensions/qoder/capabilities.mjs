import { QoderError } from './auth.mjs';
import { LEGACY_MODEL_IDS, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW } from './legacy.mjs';
export { MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW };

export const BASE_URL = 'https://api2-v2.qoder.sh/model/v1';
export const CHAT_URL = `${BASE_URL}/chat/completions`;
// Exact routing keys from the account's assistant catalog, never display-name slugs.
// Registration separately requires a current account-scoped catalog entry.
export const SUPPORTED_MODEL_IDS = Object.freeze(['lite', 'performance', 'auto', 'qmodel', 'kmodel', 'gmodel', 'dmodel', 'ultimate', ...LEGACY_MODEL_IDS.filter(id => id !== 'ultimate')]);
// Reasoning routes retain fixed enabled mode unless an independently reviewed
// effort profile below is also present in the current bound account catalog.
export const REASONING_MODEL_IDS = Object.freeze(['qmodel', 'kmodel', 'gmodel', 'dmodel', 'ultimate', ...LEGACY_MODEL_IDS.filter(id => id !== 'efficient' && id !== 'ultimate')]);
// Reviewed request controls, intersected with each current account catalog by
// the provider. An advertised off mode is not sufficient: several tested routes
// still emitted reasoning when disabled, so those off controls remain excluded.
export const VERIFIED_THINKING_LEVELS = Object.freeze(Object.fromEntries(Object.entries({
  ultimate: ['low', 'medium', 'high', 'xhigh', 'max'], smodel: ['low', 'medium', 'high', 'xhigh', 'max'],
  qmodel_38max: ['off', 'low', 'medium', 'xhigh'], qfmodel: ['low', 'medium', 'xhigh'],
  kmodel_latest: ['low', 'high', 'max'], gfmodel: ['high', 'max'], dmodel: ['high', 'max'], dfmodel: ['low', 'high', 'max'],
}).map(([id, levels]) => [id, Object.freeze(levels)])));
export const QODER_REASONING_FORMAT = 'rotom-qoder-ultimate-v1';
export const SONUS_REASONING_FORMAT = 'rotom-qoder-sonus-v1';
export const ULTIMATE_COSY_REASONING_FORMAT = 'rotom-qoder-ultimate-cosy-v1';
export const OPAQUE_MODEL_IDS = Object.freeze(['ultimate', 'smodel']);
const fail = (code) => { throw new QoderError(code); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const DEFAULT_CONTEXT_WINDOW = 128000;
export const EXPANDED_INPUT_MODEL_IDS = Object.freeze(['ultimate', 'kmodel_latest', 'dfmodel']);
const validContext = (n) => Number.isSafeInteger(n) && n >= MIN_CONTEXT_WINDOW && n <= MAX_CONTEXT_WINDOW;
export function inputCapabilities(entry) {
  const active = entry?.enabled === true && entry.reviewed === true && entry.format === 'openai';
  const reviewed = active && EXPANDED_INPUT_MODEL_IDS.includes(entry.id);
  const expanded = reviewed && entry.reportedContexts?.includes(400000) === true;
  // Pi's window includes answer/safety space and the native compaction reserve,
  // so it is a managed budget, not the upstream limit. For the three reviewed
  // expanded-input models with a 400K selector, the maintainer aligned it with
  // the Codex-declared 272000 to keep one compaction percentage across
  // providers; the fixed 400K wire selector still is not an advertised capacity.
  // All other active routes preserve the catalog's reported context window
  // (falling back to the largest valid selector or DEFAULT_CONTEXT_WINDOW when
  // absent) without an artificial 32K clamp. Explicit output budgets retain
  // Pi's native context headroom clamp; with no requested budget, the service
  // decides output length.
  if (expanded) {
    return Object.freeze({ images: entry.reportedImages === true, contextWindow: 272000, contextLength: 400000 });
  }
  const reportedContexts = active && Array.isArray(entry.reportedContexts) ? entry.reportedContexts.filter(validContext) : [];
  const largestContext = reportedContexts.length ? Math.max(...reportedContexts) : undefined;
  const reportedWindow = active && validContext(entry.reportedContextWindow) ? entry.reportedContextWindow : undefined;
  const contextWindow = reportedWindow ?? largestContext ?? DEFAULT_CONTEXT_WINDOW;
  return Object.freeze({ images: reviewed && entry.reportedImages === true, contextWindow, contextLength: contextWindow });
}
// Only inline, canonical base64 in the three exercised codecs.
export function imageByteLength(data, mime) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime) || typeof data !== 'string' || !data.length) fail('invalid_image');
  if (data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) fail('invalid_image');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) fail('invalid_image');
  const valid = mime === 'image/png' ? bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : mime === 'image/jpeg' ? bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) fail('invalid_image');
  return bytes.length;
}

// Lossless adapters for the observed Ultimate and Sonus replay schemas. Opaque
// server state is never decrypted, interpreted as instructions or used as auth.
// Pi persists native reasoning.encrypted details. Sonus and Ultimate COSY use
// distinct formats packing target_hash with ciphertext, without recomputing it.
export function reasoningItem(item, modelId = 'ultimate', cosyUltimate = false) {
  if (!OPAQUE_MODEL_IDS.includes(modelId)) fail('opaque_reasoning_replay_unsupported');
  const hashed = modelId === 'smodel' || modelId === 'ultimate' && cosyUltimate;
  if (!record(item) || Object.keys(item).sort().join(',') !== (hashed ? 'encrypted_content,id,target_hash' : 'encrypted_content,id') ||
      typeof item.id !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(item.id) ||
      typeof item.encrypted_content !== 'string' || !item.encrypted_content ||
      Buffer.byteLength(item.encrypted_content) > 64 * 1024 || /[\x00-\x1f\x7f]/.test(item.encrypted_content)) fail('opaque_reasoning_replay_unsupported');
  if (hashed && (typeof item.target_hash !== 'string' || !/^[\x21-\x7e]{64}$/.test(item.target_hash))) fail('opaque_reasoning_replay_unsupported');
  return { id: item.id, encrypted_content: item.encrypted_content, ...(hashed ? { target_hash: item.target_hash } : {}) };
}
export function reasoningDetailsToItem(details, modelId = 'ultimate') {
  if (!Array.isArray(details) || details.length !== 1) fail('opaque_reasoning_replay_unsupported');
  const d = details[0];
  const formats = modelId === 'smodel' ? [SONUS_REASONING_FORMAT] : modelId === 'ultimate' ? [QODER_REASONING_FORMAT, ULTIMATE_COSY_REASONING_FORMAT] : [];
  if (!record(d) || Object.keys(d).sort().join(',') !== 'data,format,id,type' || d.type !== 'reasoning.encrypted' || !formats.includes(d.format)) fail('opaque_reasoning_replay_unsupported');
  if (modelId === 'smodel' || d.format === ULTIMATE_COSY_REASONING_FORMAT) {
    if (typeof d.data !== 'string' || Buffer.byteLength(d.data) > 128 * 1024) fail('opaque_reasoning_replay_unsupported');
    let item; try { item = JSON.parse(d.data); } catch { fail('opaque_reasoning_replay_unsupported'); }
    if (item?.id !== d.id) fail('opaque_reasoning_replay_unsupported');
    return reasoningItem(item, modelId, d.format === ULTIMATE_COSY_REASONING_FORMAT);
  }
  return reasoningItem({ id: d.id, encrypted_content: d.data }, modelId);
}
export function validateReasoningSignature(signature, modelId = 'ultimate') {
  if (typeof signature !== 'string' || Buffer.byteLength(signature) > 128 * 1024) fail('opaque_reasoning_replay_unsupported');
  let details;
  try { details = JSON.parse(signature); } catch { fail('opaque_reasoning_replay_unsupported'); }
  reasoningDetailsToItem(details, modelId);
}

// Stop waiting even when a local read or injected transport ignores cancellation.
// The operation may finish later; racing is not proof of remote cancellation.
export async function abortable(operation, signal) {
  if (signal.aborted) fail('aborted');
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(new QoderError('aborted'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      if (signal.aborted) fail('aborted');
      return operation(signal);
    }), cancelled]);
  } finally { signal.removeEventListener('abort', abort); }
}
