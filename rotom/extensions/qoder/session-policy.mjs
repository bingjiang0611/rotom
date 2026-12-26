import { QoderError } from './auth.mjs';
import { MODEL, PROVIDER_ID, createQoderProvider } from './provider.mjs';
import { CREDIT_ENTRY } from './credits.mjs';
import { abortable, SUPPORTED_MODEL_IDS } from './transport.mjs';
import { PROVIDER_METADATA_EVENT, qoderDiagnosticAttributes } from './diagnostics.mjs';
import { CODE_HELP } from './help.mjs';

export { PROVIDER_METADATA_EVENT } from './diagnostics.mjs';

async function refreshRegistry(ctx, { force = false, signal } = {}) {
  const deadline = AbortSignal.timeout(30000);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const result = await abortable(() => ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], allowNetwork: true, force, signal: bounded }), bounded);
    if (result.aborted || result.errors.has(PROVIDER_ID)) throw new QoderError('catalog_refresh_failed');
  } catch {
    // Registry/provider errors can contain private upstream bodies. Keep the
    // stream error stable. No inference was sent, so Pi's bounded retry budget
    // recognizes this code and re-runs the refresh on its next attempt.
    throw new QoderError(signal?.aborted ? 'aborted' : 'catalog_refresh_failed');
  }
}

export function qoderEnabled(env = process.env) {
  if (env.ROTOM_QODER === undefined || env.ROTOM_QODER === '1') return true;
  if (env.ROTOM_QODER !== '0') throw new QoderError('invalid_opt_in');
  return false;
}

export const BINDING_TYPE = 'qoder-account-v1';
const LEGACY_BINDING_TYPE = 'qoder-experimental-account-v1';
const fingerprintValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const accountBindings = entries => entries.filter(e => e.type === 'custom' && [BINDING_TYPE, LEGACY_BINDING_TYPE].includes(e.customType));

// Account ownership covers the whole session tree, not just the active branch.
// A custom entry survives compaction without entering model context.
export function bindSessionAccount(manager, append, fingerprint) {
  if (!fingerprintValid(fingerprint)) throw new QoderError('credential_identity_unavailable');
  const entries = manager.getEntries();
  const bindings = accountBindings(entries);
  if (bindings.some(e => e.data?.version !== 1 || !fingerprintValid(e.data?.fingerprint))) throw new QoderError('account_binding_invalid');
  if (bindings.some(e => e.data.fingerprint !== fingerprint)) throw new QoderError('account_changed_start_new_session');
  if (bindings.length) return;
  // First use binds the current account, including previously unbound histories.
  // This records the binding going forward, not the provenance of older messages.
  append(BINDING_TYPE, { version: 1, fingerprint, pricing: 'unknown' });
  if (!manager.getEntries().some(e => e.type === 'custom' && e.customType === BINDING_TYPE && e.data?.fingerprint === fingerprint)) throw new QoderError('account_binding_not_saved');
}

const NOTICE_REPEAT_MS = 120_000;

export function installSessionPolicy(pi) {
  let current, catalogRefresh, meterOwner, epoch = 0, lastNotice = {};
  // Credits stay in persisted session entries rather than extension status UI.
  // The bundled Pi fork reads those entries into its normal usage row, while
  // /qoder-credits remains the explicit account snapshot. Numeric $0 model costs
  // are still implementation placeholders and are never displayed as Qoder USD.
  const attach = (ctx, continuing = false) => {
    current = ctx;
    epoch++;
    // Only metering can outlive a turn: a dispatched background summary may
    // finish after the next turn or while the foreground adopts its result.
    const manager = ctx?.sessionManager, sessionId = manager?.getSessionId?.();
    if (!continuing || meterOwner?.manager !== manager || meterOwner?.sessionId !== sessionId) {
      meterOwner = sessionId ? { manager, sessionId } : undefined;
    }
  };
  for (const event of ['session_start', 'session_before_tree', 'model_select']) pi.on(event, (_event, ctx) => attach(ctx));
  for (const event of ['before_agent_start', 'session_before_compact']) pi.on(event, (_event, ctx) => attach(ctx, true));
  pi.on('session_compaction_precompute', () => true);
  pi.on('session_shutdown', () => attach(undefined));
  pi.on('message_end', (event, ctx) => {
    if (!ctx.hasUI || event.message?.provider !== PROVIDER_ID) return;
    const code = event.message.errorMessage?.match(/Qoder: ([a-z0-9_]+)/)?.[1];
    const help = CODE_HELP[code];
    if (!help) return;
    // A retried code ends one message per attempt; say it once per burst.
    const now = Date.now();
    if (lastNotice.code === code && now - lastNotice.at < NOTICE_REPEAT_MS) return;
    lastNotice = { code, at: now };
    ctx.ui.notify(help, 'warning');
  });
  const captureScope = expectedSessionId => {
    const ctx = current, capturedEpoch = epoch, sessionId = ctx?.sessionManager.getSessionId?.();
    return () => Boolean(ctx) && current === ctx && epoch === capturedEpoch && ctx.sessionManager.getSessionId?.() === sessionId && (expectedSessionId === undefined || expectedSessionId === sessionId);
  };
  const captureBinding = () => {
    const ctx = current, valid = captureScope();
    if (!ctx) throw new QoderError('account_binding_unavailable');
    return fingerprint => {
      if (!valid()) throw new QoderError('account_binding_stale');
      bindSessionAccount(ctx.sessionManager, (type, data) => pi.appendEntry(type, data), fingerprint);
    };
  };
  const captureMetering = () => {
    const owner = meterOwner;
    return data => {
      if (!owner || owner !== meterOwner || current?.sessionManager !== owner.manager || owner.manager.getSessionId() !== owner.sessionId) return;
      const { manager, sessionId } = owner;
      const entries = manager.getEntries(), bindings = accountBindings(entries);
      if (!fingerprintValid(data.fingerprint) || !bindings.length || bindings.some(e => e.data?.version !== 1 || e.data?.fingerprint !== data.fingerprint)) return;
      if (!SUPPORTED_MODEL_IDS.includes(data.modelId) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.requestId ?? '')) return;
      if (entries.some(e => e.type === 'custom' && e.customType === CREDIT_ENTRY && e.data?.sessionId === sessionId && e.data?.requestId === data.requestId)) return;
      const selected = Object.fromEntries(['modelId', 'requestId', 'status', 'outcome', 'credits', 'billable', 'originalCredits'].filter(k => data[k] !== undefined).map(k => [k, data[k]]));
      pi.appendEntry(CREDIT_ENTRY, { version: 1, sessionId, ...selected });
    };
  };
  const refreshCatalog = async ({ signal } = {}) => {
    // Stream sessionId is a routing ID (compaction can mint its own), not the
    // session owner. Bind to lifecycle epoch + SessionManager identity instead.
    const ctx = current, valid = captureScope();
    if (!valid()) throw new QoderError('account_binding_stale');
    if (signal?.aborted) throw new QoderError('aborted');
    // Same-scope concurrent callers share one read. Cancellation of its owner
    // stops all waiters; none silently starts a replacement refresh or inference.
    if (!catalogRefresh || !catalogRefresh.valid()) {
      const pending = { valid, promise: refreshRegistry(ctx, { signal }) };
      catalogRefresh = pending;
      void pending.promise.finally(() => {
        if (catalogRefresh === pending) catalogRefresh = undefined;
      }).catch(() => {});
    }
    const pending = catalogRefresh.promise;
    if (signal) await abortable(() => pending, signal);
    else await pending;
    if (!valid()) throw new QoderError('account_binding_stale');
    if (signal?.aborted) throw new QoderError('aborted');
  };
  const notify = (text, level = 'warning') => {
    const ctx = current;
    if (!ctx?.hasUI) return;
    ctx.ui.notify(text, level);
  };
  return { captureBinding, captureMetering, captureScope, refreshCatalog, notify };
}

export async function installQoderExtension(pi, options = {}) {
  const policy = installSessionPolicy(pi);
  const externalDiagnostic = options.onDiagnostic;
  const emitMetadata = attributes => {
    if (!attributes || !Object.keys(attributes).length) return;
    try { pi.events.emit(PROVIDER_METADATA_EVENT, { provider: PROVIDER_ID, attributes }); } catch { /* Optional diagnostics are fail-open. */ }
  };
  // A catalog refresh that failed before dispatch is absorbed by the last validated
  // directory, so it never becomes a request failure. Say it once per session instead.
  let staleReuseNoticed = false;
  const noticeCatalogStaleReuse = () => {
    if (staleReuseNoticed) return;
    staleReuseNoticed = true;
    policy.notify('Qoder 模型目录刷新失败，本次沿用上次已知目录并继续推理；目录可能不是最新。持续失败请检查网络。');
  };
  let imagesOmittedNoticed = false;
  const noticeImagesOmitted = ({ images, bytes }) => {
    emitMetadata(qoderDiagnosticAttributes({ code: 'request_images_omitted', images, bytes }));
    // Only a stable UI notice can tell the user what the model can no longer see;
    // the transcript keeps the images so a later re-read is unnecessary.
    if (imagesOmittedNoticed) return;
    imagesOmittedNoticed = true;
    policy.notify(`Qoder 请求体积超出上游上限，只发送最近的图片（首次触发时省略了 ${images} 张较早的图片）；对话记录里的图片没有删除，需要查看时重新读取对应文件即可。`);
  };
  const provider = await createQoderProvider({
    ...options,
    captureBinding: policy.captureBinding,
    captureMetering: policy.captureMetering,
    refreshCatalog: policy.refreshCatalog,
    onCatalogStaleReuse: noticeCatalogStaleReuse,
    onImagesOmitted: noticeImagesOmitted,
    onDiagnostic(diagnostic) {
      emitMetadata(qoderDiagnosticAttributes(diagnostic));
      return externalDiagnostic?.(diagnostic);
    },
    onMetadata: emitMetadata,
  });
  pi.registerProvider(provider);
  const refresh = async ctx => {
    try {
      await refreshRegistry(ctx);
    } catch {
      if (ctx.hasUI) ctx.ui.notify('Qoder catalog refresh unavailable. No model request or retry was made. Log in, then start a new session; existing catalog state was retained.', 'warning');
    }
  };
  pi.on('session_start', (_event, ctx) => {
    // Interactive mode starts the same provider-scoped refresh in the background
    // after the TUI is ready. Do not hold the editor and startup resources behind
    // account/network I/O; print/RPC still complete discovery before continuing.
    if (ctx.mode === 'tui') return;
    return refresh(ctx);
  });
  // UI notification only, never a conversation message: account balances must
  // not enter normal prompts, compaction, branch summaries or resumed history.
  pi.registerCommand('qoder-credits', { description: 'Read current Qoder Credit pools; no model request or inferred request debit', handler: async (_args, ctx) => {
    if (!ctx.hasUI) throw new QoderError('quota_ui_unavailable');
    const valid = policy.captureScope(ctx.sessionManager.getSessionId());
    if (!valid()) throw new QoderError('quota_context_unavailable');
    try {
      // Auth resolution is provider-owned; quota does not require an enabled
      // model or change the user's current selection.
      const model = MODEL;
      const bindings = accountBindings(ctx.sessionManager.getEntries());
      if (bindings.some(e => e.data?.version !== 1 || !fingerprintValid(e.data?.fingerprint) || e.data.fingerprint !== bindings[0].data.fingerprint)) throw new QoderError('account_binding_invalid');
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!valid()) return;
      if (!auth.ok) throw new QoderError('quota_identity_unavailable');
      const snapshot = await provider.getQuotaUsage({ apiKey: auth.apiKey, expectedFingerprint: bindings[0]?.data?.fingerprint, signal: AbortSignal.timeout(15000) });
      if (!valid()) return;
      const lines = Object.entries(snapshot.pools).map(([name, pool]) => `${name}: ${pool ? `remaining ${pool.remaining ?? '?'} / ${pool.total ?? '?'} ${pool.unit} (used ${pool.used ?? '?'})` : 'not reported'}`);
      ctx.ui.notify(`Qoder Credit snapshot (${new Date(snapshot.observedAt).toISOString()})\n${lines.join('\n')}\nAccount snapshot only; shared/concurrent use may change it. Not per-request debit or USD cost.`, 'info');
    } catch {
      if (valid()) ctx.ui.notify('Qoder Credit snapshot unavailable. Check login/account and use a new session after an account change. No model request or retry was made.', 'warning');
    }
  } });
  return provider;
}
