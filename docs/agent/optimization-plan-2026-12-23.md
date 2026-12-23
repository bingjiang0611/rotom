# Rotom 100× Optimization Technical Plan (2026-12-23)

## 1. Context & Forensic Baseline

This plan synthesizes a 14-day read-only audit (2026-12-09 to 2026-12-23 UTC) across two active macOS workstations (`host-a`: interactive development, 219 active sessions / 32,465 tool calls; `host-b`: heavy long-running & automated workflows, 107 active sessions / 104,354 tool calls) plus comparative benchmark analysis against top agent browser and computer-use tools (`cua-driver`, `OpenCode browse`, `Ardia Browser`).

### Key Verified Findings

| Area | Measured Signal (14-day two-host window) | Verified Root Cause |
| --- | --- | --- |
| **Provider / Retry / Qoder** | `pi.agent.run` failure rate 16.9%–19.0%; 77%–88% of provider errors reach the user; one bad session accounted for 83.4% (547/656) of `host-b` failed runs | ① Unbounded connection retry loop (`agent-session.ts:4118-4170`) waits up to 8–9 rounds in headless/automated sessions; ② `upstream_error_frame` (HTTP 200 carrying 403/quota frame) & `BalanceError` (HTTP 500) are retried 4× despite being terminal; ③ Cross-provider opaque reasoning blocks trigger 107 consecutive `Qoder: opaque_reasoning_replay_unsupported` failures; ④ No circuit breaker for repeated API-key resolution failures (393 consecutive failures in one session) |
| **Browser** | `browser_inspect` 8.3%–21.8% error, `browser_interact` 21.2%–23.6% error; `host-b` agents called `browser_devtools:evaluate` 1,965× vs `browser_interact` 264× (7.4:1 escape ratio) | ① Redundant required `operation: "execute"` field accounts for 36% (27/74) of real `browser_interact` errors; ② Hard tab quotas (`2/origin`, `4/agent`) account for 58% (60/103) of real `browser_inspect` errors; ③ 23-parameter `browser_inspect` triggers strict-schema model kitchen-sink loops (43 errors); ④ Zero `shadowRoot` traversal, same-origin-only `full-read.js`, rigid hit-test on transparent backdrops, no single-round-trip `browser_execute`, no structured extraction or bounded `network_body` on main path, and 12s `evaluate` timeouts on hand-rolled polling (73×) |
| **Computer Use** | 0/10 UI-mutation completions on `host-a`; 10× 33s `look` timeouts on Electron apps; 419/495 `verification: not_reported` on `host-b`; single session inflated to 177 MB (50% `details.outline` + 23.5% base64 images); >99% empty trace directories (636/643 & ~1,518/1,525) | ① Synchronous full-tree AX BFS (~10–14 IPC/node × 2,000 nodes) + forced `SCShareableContent` capture hits `LOOK_TIMEOUT_MS = 33_000`; ② Private `SLEventPostToPid` L2 delivery has 0/5 live success; ③ Existing `cdp.ts`/`cdp-outline.ts` fast path excludes Electron apps (`platform/macos/browser.ts:25-33`); ④ Restored state hardcodes `epoch = 0` (`bridge.ts:2819`); ⑤ `details.outline` & screenshots persist inline in JSONL; ⑥ `TraceRecorder` creates session dir in constructor on every `session_start`; ⑦ Computed `changesBetween` diff is discarded instead of promoted to verification |
| **`pi-goal` & Compaction** | `goal-state` snapshots consume 16%–56% of JSONL size (up to 27.4 MB / 8,822 entries in one file); unbounded goal ran 378 auto turns / 140M tokens before `blocked`; compaction summaries snowball from 10 KB to 61.5 KB (`readFiles` up to 328), collapsing intervals from 276 → 67 turns; `context_recall` used in only 2.8%–5.5% of post-compaction windows | ① `runtime-dispatch.ts:303-313` appends full `ActiveGoal` JSON on every `context` event; ② No default soft checkpoint on unbounded goals; ③ Compaction merges unbounded `readFiles` union and incrementally grows prose summary without token cap or structured handoff |
| **`tasklist`** | Shipped 2026-12-20 (`0.5.5`); post-launch TUI multi-step adoption is 0/20 (`host-a`, excluding self-audit) and 1/8 (`host-b`, never updated past `0/4`) | Registered with zero static `promptGuidelines`, `copy.ts` discourages exploratory work, strict 64-char title cap triggers validation failures, replace-only API, hides immediately on `agent_end` |
| **`sol-pi`** | `actionFusion` (`then_run`) active on 70% of `edit`/`write` calls; `observationPack` replaced 149k/688k large outputs; `evidencePreservingReducer` fired only 3–4× and hit retired Codex quota; `compactionOffload` silently disabled when user `sol-pi.json` omitted the field | ① `then_run` rejects plain string (22.3% of `host-b` edit errors); ② Reducer diagnostic regex matches only 0.33% of bash calls (misses `vitest`, `tsc`, `node --test`, `xcodebuild`, `cargo check`); ③ Reducer model pinned to retired Codex model instead of `tokenswitch/Deepseek-V4.1-Flash-1214` |
| **Core Tools / Hygiene / Evals / Obs** | `bash` = 73%–74% of calls (57% start with `cd ... &&`); 76%–86% of file reads bypass native `read`; `host-b` harvest model table inflated to 57–75/100; `receipts.ts` triggered 2 friction reports; 41/99 `host-b` sessions missing traces (37 in worktrees) | ① `bash` has no `cwd` arg and `read` reads only one file/range per call (14-tool surface stays minimal without adding `grep`/`find`/`ls`); ② `receipts.ts` hardcodes `MUTATION_TOOLS = {edit, write}` and marks truncated-with-saved-log outputs `unreadable`; ③ `harvest-repeat.ts` omits `v2Models`/`interventionModels`/`compaction-harvest` from routine-repeat subtraction; ④ `observability/index.ts` silently skips init without recording why |

---

## 2. Approved Architectural Decisions

1. **Keep & Activate `tasklist`** (do not remove): add concise static `promptGuidelines` (prefix-cache safe per `docs/agent/contracts/tool-surface.md`), raise title limit 64 → 140 chars, add incremental step-patch support alongside full replace, and keep completed checklists visible until the next task.
2. **Keep & Tune `sol-pi`**: switch `evidencePreservingReducer` to `tokenswitch/Deepseek-V4.1-Flash-1214`, widen diagnostic command regex, harden JSON extraction for reasoning models, allow `then_run: string | { command, timeout }`, and preserve `compactionOffload` default when omitted in partial configs.
3. **Computer Use 100× ("operate any software in background")**:
   - **Fix 4 immediate protocol/storage landmines**: externalize `details.outline` & base64 images out of persisted JSONL, lazy-create `TraceRecorder` dirs on first CU tool call, fix `epoch = 0` restore bug + outline-fingerprint rebase + `(pid, windowRef)` lease granularity, and promote computed diffs (`changesBetween`/pixel hash) to `verification` + treat self-closing `target_closed` as success.
   - **Electron/Chromium CDP fast lane**: extend existing `cdp.ts`/`cdp-outline.ts` discovery to Electron/JCEF apps for true <100 ms zero-focus-steal background control.
   - **Pluggable `cua-driver` (embedded mode) backend**: introduce a clean macOS backend adapter targeting `cua-driver` (`serve --embedded --no-permissions-gate --no-overlay`) with two-tier delivery (`background` first → automatic transient `foreground` with frontmost-app & clipboard restore on non-AX Electron windows that drop background clicks), phasing out fragile private `SLEventPostToPid`.
   - **Closed-source non-AX fallback design**: produce an architecture ADR / prototype design for `CGVirtualDisplay` offscreen window execution as the physical macOS path for true zero-focus-steal operation of closed-source apps.
4. **Provider Retry, Circuit Breaker & Qoder Hardening**:
   - Respect TUI "Reconnecting... waiting for network" contract while bounding `_connectionRetryAttempt` in non-interactive (`print`/`json`/`rpc`) modes (default cap 3, configurable via settings).
   - Move `BalanceError`, `insufficient_quota`, and HTTP 200 + 403/quota `upstream_error_frame` to non-retryable terminal errors with privacy-safe structured classification codes (e.g., `qoder_frame_403`, `qoder_balance_error`) without persisting raw upstream bodies.
   - Strip/downgrade foreign-provider opaque reasoning blocks on Qoder request boundary while preserving same-model Qoder opaque signatures intact per `docs/agent/contracts/runtime-resources.md`.
   - Add session-level circuit breaker for repeated auth/API-key resolver failures (trip after 3 consecutive identical non-retryable credential resolution failures).
5. **Browser 100× (absorbing `OpenCode browse` & `Ardia` winning patterns into Rotom Relay)**:
   - Eliminate 94% of self-inflicted errors: make `browser_interact` `operation` optional (default `"execute"`), replace hard `2/origin` & `4/agent` tab quota errors with smart LRU reclamation of idle agent tabs, and improve parameter validation/scoping on `browser_inspect`.
   - Compact interactive snapshot by default (collapse empty `generic` wrappers targeting 3–5 KB / <100 ms) + inline DOM change diff on `browser_interact` aftermath + random prompt-injection nonce boundary fences around untrusted page content.
   - Pierce modern web blindspots: open `shadowRoot` traversal in `rendered-text.js` & `full-read.js`, cross-origin iframe `childSessionEntries` in `full-read.js`, smart interior click-point fallback on transparent backdrops in `hit-test.js`, and one-shot semantic `(role, name)` re-anchor on stale refs.
   - First-class single-round-trip **`browser_execute`** pipeline (open/navigate + in-page cancellable `waitFor` predicate + batched actions + structured extraction `extract_table`/`forms`/`links` + bounded `network_body` + optional `autoClose`).
6. **`pi-goal` & Compaction Hardening**:
   - Throttle/dedupe `goal-state` persistence to structural transitions (eliminating 16%–56% JSONL bloat) + configurable default soft checkpoint guardrail for unbounded goals (e.g. 60 auto turns / 30M tokens) + honor circuit-breaker terminal errors.
   - Cap compaction summary size (≤4k tokens), cap carried `readFiles` tail, preserve structured `## Contract Anchors`, and emit compaction-collapse handoff advisory when ≥5 compactions shrink intervals by >30%.
7. **Core Tool Surface (keep 14-tool surface without adding `grep`/`find`/`ls`)**:
   - Add optional `cwd` parameter to `bash` (eliminates ~57% repetitive `cd <dir> &&` boilerplate).
   - Upgrade `read` with optional batch/multi-range reads (`files`/`ranges`, fully backward-compatible with single `path`/`offset`/`limit`).
   - Fix `coding-policy/receipts.ts`, `rotom/evals` harvest accounting & `edit_retry_without_read` precision, and `observability/index.ts` unavailable-reason marker.

---

## 3. Parallel Execution Architecture (6 Strictly Disjoint Worktree Lanes)

Integration branch: `feat/rotom-2026-12-optimization` (off `main`).  
Each lane executes autonomously in its own git worktree and sub-branch (`feat/opt-20261223-lane-1..6`) powered by `rotom -p --model tokenswitch/Deepseek-V4.1-Flash-1214 --thinking xhigh`, with **zero overlapping file ownership**. Vendoring (`rotom/extensions/third-party/vendor/*.tgz`, `product-config.mjs`, `package-lock.json`) and Pi fork rebuild (`npm run build:pi && npm run check:pi`) happen once during final commander integration to avoid lockfile conflicts.

| Lane | Sub-branch | Exclusive Write Scope | Primary Verification Gate |
| --- | --- | --- | --- |
| **Lane 1 (`hygiene-evals-obs`)** | `feat/opt-20261223-lane-1` | `rotom/extensions/coding-policy/**`, `rotom/extensions/observability/**`, `rotom/evals/**` | `node --test` on coding-policy & observability tests + `rotom/evals` unit/loop tests & typecheck |
| **Lane 2 (`qoder-provider-retry`)** | `feat/opt-20261223-lane-2` | `rotom/extensions/qoder/**`, `packages/rotom-pi/packages/ai/src/utils/retry*.ts` (+ tests), `packages/rotom-pi/packages/coding-agent/src/core/{agent-session,settings-defaults}.ts` (+ retry tests) | Qoder test suite + `packages/rotom-pi` ai & coding-agent retry/session tests + `tsc --noEmit` |
| **Lane 3 (`core-tasklist-solpi`)** | `feat/opt-20261223-lane-3` | `rotom/extensions/tasklist/**`, `packages/rotom-sol-pi/**`, `packages/rotom-pi/packages/coding-agent/src/core/tools/{bash,read}.ts` (+ tests), `packages/rotom-pi/packages/coding-agent/src/core/compaction/**` (+ tests) | `tasklist` tests + `packages/rotom-sol-pi` `npm run check` + `packages/rotom-pi` tools & compaction tests |
| **Lane 4 (`pi-goal-hardening`)** | `feat/opt-20261223-lane-4` | `packages/rotom-goal/**` | `packages/rotom-goal` `npm run check && npm test` |
| **Lane 5 (`browser-100x`)** | `feat/opt-20261223-lane-5` | `rotom/extensions/browser/**` | Full `rotom/extensions/browser` test suite + contract/schema checks |
| **Lane 6 (`computer-use-100x`)** | `feat/opt-20261223-lane-6` | `packages/rotom-computer-use/**`, `rotom/extensions/third-party/computer-use/**` | `packages/rotom-computer-use` `npm run typecheck && npm test` + schema/invariants/lifecycle/output checks |

---

## 4. Integration, Acceptance & Measurable Targets

After all 6 lanes pass independent review and unit gates:
1. Merge `feat/opt-20261223-lane-1..6` into `feat/rotom-2026-12-optimization`.
2. Repack updated vendored packages (`rotom-sol-pi`, `rotom-goal`, `rotom-computer-use`) into `rotom/extensions/third-party/vendor/`, sync `package.json`, `package-lock.json`, `rotom/runtime/product-config.mjs`, and `rotom/package.json` `files` list where needed.
3. Rebuild & verify Pi fork: `cd rotom && npm run build:pi && npm run check:pi`.
4. Run integration gates: `npm --prefix rotom run test:distribution`, `npm --prefix rotom run test:providers`, `python3 scripts/audit-public.py --root .`, and ledger validation (`npm --prefix rotom/evals run loop -- ledger`).
5. Target metrics (for post-deployment live tracking; unit/integration verified on branch, live multi-day metrics pending rollout):
   - `pi.agent.run` failure rate (excluding external network outages): ≤ 3%.
   - `browser_interact` / `browser_inspect` real error rate: < 3%; compact snapshot size ↓ 5–10×.
   - Computer Use Electron observation latency: < 300 ms (vs 33 s timeout); JSONL CU storage share < 5%; empty trace dirs: 0 new.
   - `pi-goal` JSONL snapshot share: < 3%; compaction summary capped ≤ 4k tokens.
   - `tasklist` post-launch TUI multi-step adoption: ≥ 50%.
   - `bash` `cd ... &&` prefix share: < 15%.
