import { QoderError } from './auth.mjs';
import { CATALOG_URL, catalogHeaders } from './catalog-auth.mjs';
import { abortable, SUPPORTED_MODEL_IDS, SUPPORTED_MODEL_FORMATS, MIN_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW, inputCapabilities } from './transport.mjs';

export const CATALOG_TTL_MS = 60 * 60 * 1000;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = code => { throw new QoderError(code); };
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\p{C}\r\n]/u.test(value);

function thinkingConfig(value) {
  if (!record(value) || !record(value.enabled) || !record(value.enabled.efforts)) return;
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'].filter(k => record(value.enabled.efforts[k]));
  if (!efforts.length) return;
  const defaults = efforts.filter(k => value.enabled.efforts[k].is_default === true);
  return Object.freeze({ efforts: Object.freeze(efforts), disabled: record(value.disabled), ...(defaults.length === 1 ? { defaultEffort: defaults[0] } : {}) });
}

function contextSelectors(value) {
  if (!record(value) || Object.keys(value).length > 16) return Object.freeze([]);
  return Object.freeze([['200K', 200000], ['400K', 400000], ['1M', 1000000]].filter(([key, count]) => record(value[key]) && value[key].token_count === count).map(([, count]) => count));
}

const ENTERPRISE_MODEL_IDS = Object.freeze({
  '旗舰（Ultra）': 'ultimate',
  'GLM-5.4': 'gmodel_latest',
  'Kimi-K3.1-Pro': 'kmodel_latest',
  'Deepseek-V4.1-Flash-1214': 'dfmodel',
});

export function parseCatalog(body) {
  if (!record(body)) fail('catalog_invalid');
  const assistant = body.assistant, enterprise = body.byok_enterprise;
  if (assistant === undefined && enterprise === undefined) fail('catalog_invalid');
  if (assistant !== undefined && (!Array.isArray(assistant) || assistant.length > 256)) fail('catalog_invalid');
  if (enterprise !== undefined && (!Array.isArray(enterprise) || enterprise.length > 256)) fail('catalog_invalid');
  const seenKeys = new Set(), seenIds = new Set(), entries = [];
  const add = (raw, scene) => {
    if (!record(raw)) return;
    if (scene === 'assistant' && raw.source !== 'system') return;
    if (scene === 'enterprise' && raw.source !== 'organization') return;
    // Only the four reviewed models are parsed; every other upstream route is
    // ignored so additions or changes elsewhere cannot block catalog refresh.
    const id = scene === 'enterprise' ? ENTERPRISE_MODEL_IDS[raw.display_name] : raw.key;
    if (!SUPPORTED_MODEL_IDS.includes(id ?? '')) return;
    if (!/^[a-z][a-z0-9_.-]{0,95}$/.test(raw.key ?? '') || !text(raw.display_name) || typeof raw.enable !== 'boolean' || seenKeys.has(raw.key)) fail('catalog_invalid');
    seenKeys.add(raw.key);
    if (seenIds.has(id)) return;
    seenIds.add(id);
    // Only the four reviewed models are exposed from the enterprise catalog;
    // BYOK/enterprise entries use organization routing keys and formats.
    const format = SUPPORTED_MODEL_FORMATS.includes(raw.format) ? raw.format : 'unsupported';
    // Upstream reports max_input_tokens 0 when it publishes no flat limit and
    // carries capacity only in context_config; treat 0 like an absent value.
    // A present non-zero value must still be a sane bound, so a corrupt value
    // fails the catalog closed.
    const limit = raw.max_input_tokens;
    const hasLimit = limit !== undefined && limit !== null && limit !== 0;
    if (hasLimit && (!Number.isSafeInteger(limit) || limit < MIN_CONTEXT_WINDOW || limit > MAX_CONTEXT_WINDOW)) fail('catalog_invalid');
    const reportedContexts = contextSelectors(raw.context_config);
    // Keep a derived window so organization dispatch metadata still has an
    // explicit integer bound when the upstream flat field is absent or 0.
    const reportedContextWindow = hasLimit ? limit : (reportedContexts.length ? Math.max(...reportedContexts) : undefined);
    const entry = { id, name: raw.display_name, enabled: raw.enable, reviewed: true,
      routeKey: raw.key, source: scene === 'enterprise' ? 'organization' : 'system', format,
      reportedContextWindow, reportedContexts,
      // Claims require the reviewed profile AND the current account declaration.
      reportedImages: raw.is_vl === true, reportedReasoning: raw.is_reasoning === true,
      reportedThinking: thinkingConfig(raw.thinking_config),
    };
    entries.push(Object.freeze({ ...entry, contextWindow: inputCapabilities(entry).contextWindow }));
  };
  for (const raw of assistant ?? []) add(raw, 'assistant');
  for (const raw of enterprise ?? []) add(raw, 'enterprise');
  return Object.freeze(entries);
}

const CONTEXT_LABELS = new Map([[200000, '200K'], [400000, '400K'], [1000000, '1M']]);

/** Persist only the bounded, validated catalog fields needed to reconstruct account capabilities. */
export function catalogMetadata(entries) {
  const serialize = entry => ({
    source: entry.source ?? 'system', key: entry.routeKey ?? entry.id, display_name: entry.name, enable: entry.enabled, format: entry.format,
    max_input_tokens: entry.reportedContextWindow, is_vl: entry.reportedImages, is_reasoning: entry.reportedReasoning,
    context_config: Object.fromEntries(entry.reportedContexts.map(count => [CONTEXT_LABELS.get(count), { token_count: count }]).filter(([key]) => key)),
    ...(entry.reportedThinking ? { thinking_config: {
      enabled: { efforts: Object.fromEntries(entry.reportedThinking.efforts.map(level => [level, { is_default: level === entry.reportedThinking.defaultEffort }])) },
      ...(entry.reportedThinking.disabled ? { disabled: {} } : {}),
    } } : {}),
  });
  const assistant = entries.filter(entry => entry.source !== 'organization').map(serialize);
  const enterprise = entries.filter(entry => entry.source === 'organization').map(serialize);
  return { version: 1, assistant, ...(enterprise.length ? { byok_enterprise: enterprise } : {}) };
}

/** Re-run the authoritative parser before trusting a provider-owned disk cache. */
export function parseCatalogMetadata(value) {
  if (!record(value) || value.version !== 1) fail('catalog_invalid');
  return parseCatalog({ assistant: value.assistant, ...(value.byok_enterprise !== undefined ? { byok_enterprise: value.byok_enterprise } : {}) });
}

export async function fetchCatalog(credential, { fetchImpl = globalThis.fetch, signal, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  let response, reader;
  const abort = () => { controller.abort(); void reader?.cancel().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(abort, timeoutMs);
  try {
    const headers = catalogHeaders(credential);
    return await abortable(async () => {
      response = await fetchImpl(CATALOG_URL, { method: 'GET', redirect: 'error', headers, signal: controller.signal });
      if (controller.signal.aborted) { void response.body?.cancel().catch(() => {}); fail('aborted'); }
      if (!response.ok) { void response.body?.cancel().catch(() => {}); fail(`catalog_http_${response.status}`); }
      if (!response.body) fail('catalog_invalid');
      let size = 0; const chunks = [];
      reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (controller.signal.aborted) fail('aborted');
        if (done) break;
        size += value.length;
        if (size > 512 * 1024) fail('catalog_oversized');
        chunks.push(value);
      }
      if (controller.signal.aborted) fail('aborted');
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('catalog_encoding_unsupported'); }
      return parseCatalog(body);
    }, controller.signal);
  } catch (error) {
    if (error instanceof QoderError) throw error;
    throw new QoderError(controller.signal.aborted ? 'aborted' : 'catalog_request_failed');
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
    else void response?.body?.cancel().catch(() => {});
  }
}
