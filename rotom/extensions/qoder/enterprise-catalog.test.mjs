import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalog, catalogMetadata, parseCatalogMetadata } from './catalog.mjs';
import { inputCapabilities } from './capabilities.mjs';
import { createQoderFetch, CHAT_URL } from './transport.mjs';
import { LEGACY_URL } from './legacy.mjs';

const credential = { accessToken: 'fixture-secret', uid: 'fixture-user', org: 'fixture-org', machineId: 'fixture-machine', fingerprint: 'a'.repeat(64) };
const enterprise = (key, display_name, format, patch = {}) => ({
  key, display_name, source: 'organization', enable: true, format, max_input_tokens: 0, is_vl: true, is_reasoning: true,
  context_config: { '200K': { token_count: 200000 }, '400K': { token_count: 400000 }, '1M': { token_count: 1000000 } },
  thinking_config: { enabled: { efforts: { low: {}, medium: {}, high: { is_default: true }, xhigh: {}, max: {} } } }, ...patch,
});
const four = () => [
  enterprise('mode-d98246c0ef8840b399161f798f5831b1', '旗舰（Ultra）', 'responses'),
  enterprise('mode-0effee77178043b29c05089b0adb2f83', 'GLM-5.4', 'openai', { thinking_config: { disabled: {}, enabled: { efforts: { high: { is_default: true }, max: {} } } } }),
  enterprise('mode-e0c4e7eb7f6046958a2378b182b22311', 'Kimi-K3.1-Pro', 'kimi-responses-api'),
  enterprise('mode-6eb01c1921684b2ab0f83539ab68ffd6', 'Deepseek-V4.1-Flash-1214', 'openai', { thinking_config: { disabled: {}, enabled: { efforts: { low: {}, high: { is_default: true }, max: {} } } } }),
];
const decode = value => {
  const normal = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=', custom = '_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!$';
  const base = [...value].map(c => normal[custom.indexOf(c)]).join(''), n = base.length, a = Math.floor(n / 3);
  return JSON.parse(Buffer.from(base.slice(n - a) + base.slice(a, n - a) + base.slice(0, a), 'base64').toString('utf8'));
};

test('enterprise catalog exposes only the four reviewed organization models and round-trips routing metadata', () => {
  const list = parseCatalog({ assistant: [], byok_enterprise: [
    enterprise('mode-unreviewed000000000000000000000000', 'Qwen4-Max', 'openai'), ...four(),
  ] });
  assert.deepEqual(list.map(e => e.id), ['ultimate', 'gmodel_latest', 'kmodel_latest', 'dfmodel']);
  assert.deepEqual(list.map(e => e.format), ['responses', 'openai', 'kimi-responses-api', 'openai']);
  assert.ok(list.every(e => e.reviewed && e.source === 'organization' && e.routeKey.startsWith('mode-')));
  assert.ok(list.every(e => e.reportedContextWindow === 1000000));
  assert.equal(list[0].contextWindow, 272000); assert.equal(list[1].contextWindow, 1000000);
  assert.equal(inputCapabilities(list[0]).images, true); assert.equal(inputCapabilities(list[1]).images, false);
  const metadata = catalogMetadata(list);
  assert.doesNotMatch(JSON.stringify(metadata), /fixture-secret/);
  assert.deepEqual(parseCatalogMetadata(metadata), list);
});

test('enterprise models missing upstream are omitted and unreviewed entries are ignored', () => {
  const present = parseCatalog({ byok_enterprise: [
    { key: 'mode-future', display_name: 'Future-Model', source: 'organization', enable: true, format: 'openai', max_input_tokens: 0 },
    ...four().slice(0, 1),
  ] });
  assert.deepEqual(present.map(e => e.id), ['ultimate']);
  assert.deepEqual(parseCatalog({ byok_enterprise: [] }), []);
});

test('organization entries route to the COSY endpoint with mode key, source and format', async () => {
  const entries = parseCatalog({ byok_enterprise: four() });
  for (const entry of entries) {
    let seen;
    const fetch = createQoderFetch({
      modelId: entry.id, legacyModel: entry, getToken: async () => credential.accessToken, getLegacyCredential: () => credential,
      fetchImpl: async (url, init) => {
        seen = { url, headers: init.headers, body: decode(init.body) };
        return new Response('', { status: 403 });
      },
    });
    await assert.rejects(fetch(CHAT_URL, { method: 'POST', body: JSON.stringify({ model: entry.id, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }), { code: 'http_403' });
    assert.equal(seen.url, LEGACY_URL);
    assert.equal(seen.headers['X-Model-Key'], entry.routeKey);
    assert.equal(seen.headers['X-Model-Source'], 'organization');
    assert.equal(seen.body.model_config.key, entry.routeKey);
    assert.equal(seen.body.model_config.source, 'organization');
    assert.equal(seen.body.model_config.format, entry.format);
  }
});
