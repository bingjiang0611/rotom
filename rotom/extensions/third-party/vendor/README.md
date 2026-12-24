# Locked Subagent distribution

The default product selects **`pi-subagents@0.52.1-rotom.17`**, independently maintained in the repository's `packages/rotom-subagents/`. New builds consume its reviewed archive, not installed source or a patch stack. This is a Subagent fork, not a Pi fork.

- Archive: `pi-subagents-0.52.1-rotom.17.tgz`
- SHA256: `70ab2e6d828549c5dab4408f44299a8eaa1487dc83e90dd274073f43922bb488`
- SHA512 SRI: `sha512-Y05pQVhxPk9aA3fhKBqI8Fp+zABwiArSd4WGMB2eYAxE4TmcAmtlWlBkDfjwiCB4cjbRhnm3RhTU4kL87HDOfA==`
- Source digest: `154581fa2820676a2442144b60f2e9f3152675fc3afa2ebe52b5cd0cc2bcab98`

`.rotom.17` adds the host task protocol v1 and session liveness.

`.rotom.16` surfaces wall-clock time limits and remaining time in parent status/list/wait outputs, adds a static child time-budget prompt line, and schedules a one-shot 80% soft wrap-up steer (`>=60s`, cleaned up on exit/abort). `.rotom.15` blocks `share` (GitHub Gist upload) and `sessionDir` on the product surface, makes the builtin `scout` read-only with no default output file, bounds completion notices at 8 KB with the full text in a private store file kept for seven days, and shortens blocking `subagent_wait` to a 10-minute default and 15-minute cap. `.rotom.14` loads the product browser extension for children that request browser tools. `.rotom.12` extends store device-topology checks across restarts to all POSIX platforms.

`.rotom.11` owns the explicitly selected ephemeral tool surface and evidence projection. Product wrappers retain only host publication fencing and product command/shortcut selection; standalone defaults remain unchanged.

`.rotom.10` makes the builtin roles launchable in owned scope: `delegate` and `oracle`/`advisor` declare empty ambient extensions and fresh default context (oracle now works from a parent-written decision brief), `reviewer` gains prompt-restricted read-only `bash`, and `researcher` is removed because its web tools do not exist in rotom. `.rotom.9` pauses the retiring runtime's live runners and awaits close finalization before cleanup on quit/reload/session replacement/disposal. A result arriving before the native close callback retains pending only while this process owns the matching live observer; registration is not an exit proof. It never signals historical PIDs or repairs missing old-run proof. Retired schedule execution and automatic goal-mission continuation remain disabled, including legacy opt-out sessions; old data remains untouched. Targeted status uses bounded current-session output and native recovery preflight, which is not launch authorization. Shared legacy mission/inspector readers remain. The product selects the native ephemeral schema and prompt guidance; raw execution still passes the original fences.
- Upstream: <https://github.com/nicobailon/pi-subagents>
- License: MIT, Copyright (c) 2026 Nico Bailon. Original notice remains in `package/LICENSE`; provenance and maintenance notes are in `package/UPSTREAM.md`.
- Source baseline: validated `0.52.1-dev-agent-owned-flat.7`; 213 TS and four existing mjs files retained byte-for-byte. The component has independent metadata, lockfile, tests and packaging. In `.rotom.1`, worker/scout/reviewer declare empty ambient extensions and fresh default context without expanding tools; explicit user/project overrides remain effective. `.rotom.3` explicitly loads the verified product Qoder provider for Qoder child models, preserving ambient isolation, tool ceilings, model choice and launch identity. Other custom providers still require explicit child configuration. Offline CLI/RPC coverage does not claim live inference acceptance.

The former `pi-subagents-0.52.1-rotom.0.tgz` and `pi-subagents-0.52.1-dev-agent-followthrough.2.tgz` remain **maintenance-only historical evidence** in the repository. It is neither the selected product archive nor included in new product packages. Historical patch comparisons verify and extract that original archive rather than assuming the currently installed default is still `.2`.

`package.json` keeps the exact version. `package-lock.json` resolves it to the relative archive. `runtime/product-config.mjs` pins source and integrity; build-time checks and locked npm ci verify archives. Vendor tgz are build inputs only and omitted from product packages. Startup checks installed package identity/capabilities, not installed file integrity. For a fresh source maintenance installation use `npm ci --ignore-scripts --omit=optional --legacy-peer-deps --replace-registry-host=never`, not `npm install` (which may resolve the custom version from a registry). **Do not run npm ci over a directory still used by live sessions.** Use a fresh product/prefix and leave the old files intact. Artifact users need no second extension installation: the locked dependencies are included.

Do not use `--replace-registry-host=always`: npm 11 rewrites even local archive URLs into registry URLs. The product launcher now selects `owned-process-groups-v2` for new sessions and anchors its store under `~/.local/state/rotom/subagent-store`; see `node_modules/pi-subagents/docs/owned-execution.md` for the admitted topologies. That default neither migrates live sessions nor authorizes replay, and unknown ownership remains fenced. Unselected upstream tools/templates/skills remain disabled by product policy.

The `.rotom.5` baseline also included the terminal-projection fix: projection failure preserves unknown and observed closure evidence, never authorizing replay. It is **not** in the frozen rotom 0.1.17 artifact. Component unit/SDK/type checks and current product gates are separate from the unavailable historical `test:compat` discovery path documented in the component README.

## Locked Computer Use distribution

The default source product selects **`@injaneity/pi-computer-use@0.5.1-rotom.21`**, independently maintained in `packages/rotom-computer-use/`. This is a Computer Use fork, not a Pi fork.

- Archive: `injaneity-pi-computer-use-0.5.1-rotom.21.tgz` (earlier archives are retained unchanged).
- SHA256: `c755813d83880ecb615e168add308c832c82fc6049ff90eebf9752c2eaecd73d`
- SHA512 SRI: `sha512-asfR0yr4KiGq8lxZK3PBMBpUX+xHemBMAULR14pd/kdZmjbybFUsQpA4jw5mzIJfVagHUtgKAFOedJ9jDS2UOA==`

- `.rotom.21`: TypeScript-only overhaul: bounded session artifact store for outlines/images, lazy trace sessions, restored-epoch and structural outline fingerprint fixes, per-window desktop leases, computed diff verification evidence, loopback Chromium/Electron CDP fast lane, and `cua-driver` macOS backend aligned to the real 0.73.0 Unix-socket NDJSON tool protocol (standalone daemon, snake_case tools, element-token refs). Default macOS backend selection is permission-aware `auto`: detect a binary, start a private daemon, run read-only `check_permissions`, and use `cua-driver` only when Accessibility and Screen Recording are both granted; otherwise shut it down and use the Swift helper. Explicit `cua-driver` reports actionable missing-binary/permission errors; explicit `helper` forces Swift. `cua-driver` now implements `readText`, `waitFor` and `inspectOpenTarget` (including UTF-16-safe bounded slices and live `AXOpen`/file-link inspection); `/computer-setup --check` reports read-only CuaDriver readiness. Native prebuilt bytes were rebuilt for the Route 1 Swift helper upgrades: batched AX attribute retrieval with a bounded per-node messaging timeout and 6 s walk deadline, a 2.5 s `SCShareableContent` window cache, and two-tier `default`-policy delivery with transient foreground escalation that restores frontmost app and pasteboard; helper protocol stays 11 and `CuaDriver.app` behavior is unchanged.
- `.rotom.20`: the permission guide names the helper as System Settings lists it (`pi-computer-use`) and registers one permission kind at a time, so the Screen Recording prompt does not hijack the Accessibility step. `registerPermissions` accepts an optional `kind`; omitted keeps the old both-at-once behavior. macOS helpers rebuilt from this source tree; Windows and Linux stay byte-for-byte from `.rotom.19`.
- `.rotom.19` adds the helper `permissionGuide` step panel, the display name "Rotom Computer Use" and placeholder icon (`assets/macos/AppIcon.icns`) in both bundle builders; the first-use permission menu drives the panel when the helper can draw it. The macOS arm64, x64 and universal helpers are rebuilt from this source tree (universal app carries `Contents/Resources/AppIcon.icns`, `CFBundleDisplayName` and `CFBundleIconFile`, ad-hoc signed); Windows and Linux artifacts remain byte-for-byte from upstream 0.5.1. Bundle id, `.app` name and `CFBundleName` are unchanged, and helper protocol stays 11. System Settings still lists the bundle filename (`pi-computer-use`), so the permission copy names that exact entry.
- `.rotom.18` restores the `.rotom.16` macOS Swift background fixes and rebuilt universal binary onto `main` (8 prebuilt files byte-identical to `.rotom.16`); `.rotom.17` kept TS fixes with `.rotom.15` binaries.
- `.rotom.15` makes `outlineTruncatedV1` inspect parsed `Outline` (`root`/`nodes`) and drops redundant `restoreOutline` in `bridge.ts`. `.rotom.13`–`.rotom.15` stop incomplete/truncated scans from satisfying absence.
- `.rotom.12` SIGTERMs the Linux helper on stream error so dead pipes do not leave an orphan.
- `.rotom.11` handles child stdin/stdout/stderr `error` so a failed Linux helper exec returns a tool error instead of killing Pi. Only `src/platform/linux/helper.ts` differs from `.rotom.10`.
- `.rotom.10` updates README/notices only (same code and prebuilt bytes as `.rotom.9`).
- `.rotom.9` removes all operation authorization, superseding `.rotom.8`: sensitive controls, forced quit, external file/App opens and foreground takeover need no user approval. Unconfigured Apps default to full; explicit deny/tier settings, OS permissions, activity/idle checks, leases, headless limits and user stop remain. Old broker events are accepted once without UI or persisted grants. Helper protocol/path mismatch now fails without asking to stop or touching the helper. Twelve real-broker cases fail on baseline and pass after the change. Real desktop replay is not claimed.
- `.rotom.8` removes first-use App approval for ordinary operations, including child/headless sessions, without persisting fabricated grants. Explicit deny/tier policies, sensitive-action/external-open confirmation, foreground takeover and user stop are unchanged. The two new broker cases fail on baseline with `approval_unavailable` and pass after the change. Component checks cover 336 tests (334 passed initially; the two compiler-dependent cases passed after installing the declared compiler) and full TypeScript checking. Real Preview interaction remains unverified.
- `.rotom.7` creates and validates the private broker socket directory before spawning its daemon, fixing first-use `spawn node ENOENT`.
- `.rotom.6` defers desktop permission setup to the first Computer Use tool call. Starting an interactive session no longer asks for Screen Recording; native helper bytes and the `.rotom.5` managed-update policy are unchanged.
- `.rotom.5` adds automatic product/helper synchronization. All 8 native prebuilt files remain byte-identical to the published `.rotom.4`; only the installer/source layer changes. This is not a replacement of the published rotom 0.2.0 artifact.
- The automatic path reuses the installed signing Authority's unique valid identity and seals a source-binary stamp. It prepares and verifies before stopping an identity-matched old process without another prompt, waits for unoccupied-executable readback, and never force-kills. Unknown shutdown or replacement retains its lock to prevent replay. Current native bytes plus matching Info.plist are a no-op. Manual repair retains the stop prompt. See [current evidence and limits](../../../../docs/agent/computer-use-v2/STATUS-8-auto-upgrade.md).
- Historical `.rotom.2` moves schema descriptions, recovery and result evidence into the component. Relay-first browser fallback stays product-specific. This TS-only rebuild retains all prior native helper bytes and signatures; no helper is installed or launched.
- `.rotom.6`–`.rotom.15` and `.rotom.17` reuse the same 8 native prebuilt files byte-identical; none replaces a live helper.
- Upstream: `@injaneity/pi-computer-use`, License MIT (original notice retained in `package/LICENSE`; provenance in `package/UPSTREAM.md`).
- Adds bounded IDEA background text via exact window/ref binding, synthetic internal focus and per-character full readback. Accepted AX writes without matching readback are unknown, never a reason to replay. Batches stop on unknown as well as refusal. Legacy speculative foreground retry remains off by default and unavailable in headless mode.
- The retained macOS arm64/x64/universal prebuilt artifacts are ad-hoc signed; automatic synchronization preserves existing ad-hoc trust but never silently downgrades a certificate-signed installation. No personal certificate signatures are shipped. Windows/Linux behavior and protocol 11 mismatch handling inside old sessions are unchanged.
- Earlier arm64 code passed bounded real-plugin input checks using an isolated, separately signed helper; this is not real-device evidence for the `.rotom.4` archive. Installed upgrade, final-version concurrent input, x64 execution and Swift deterministic assertions remain unverified. See [verification and limits](../../../../docs/agent/computer-use-background-text.md).

## Locked Goal distribution

`.rotom.10` makes active Goal runs continue automatically when no terminal control is selected. `goal_continue` remains an optional stable schema for carrying untrusted `next_action` planning data and may share a batch with ordinary tools. The default response-count limit is Unlimited; explicit numeric limits remain effective. Three empty automatic runs pause, while repeated identical behavior receives one change-approach prompt before a later threshold pauses. Missing user-owned decisions can use the optional `goal_blocked.needs_user_decision` field. Restored active non-waiting goals default to one fresh continuation without replaying saved plans or tools. Exhausted provider recovery schedules fresh continuations after 5, 15 and 30 minute waits before the fourth exhaustion pauses; tool calls are never replayed. Completion-review unknown results do not replay the same candidate, but a genuinely new candidate may use the remaining allowance. Repeated candidates still return a rejection without review; a new candidate after the attempt or reported-token allowance is exhausted pauses with `review_exhausted` for manual acceptance and explicit clear/resume handling. Reviewer bounds are unchanged. External-write no-replay is unchanged. `.rotom.9` keeps an inactive Goal contract immediately after a compaction summary instead of appending it as the newest message. Existing installations are not modified in place; see the component README for compatibility and deterministic verification limits.

`.rotom.12` gates the 4 `goal_*` tools to `defaultActive: false` (activated on `/goal`, resume, or active restore, deactivated on complete/clear/stop while preserving explicit `--tools`/`--exclude-tools`), fixes stale default completion-review copy, raises `REVIEW_LIMITS` (`outputTokens: 8192` clamped to `model.maxTokens`, `reportedTokens: 64_000`) with `streamSimple` low reasoning when supported, and renders elapsed wall-clock time in dynamic continuation/resume prompts. `.rotom.11` made the bounded completion reviewer opt-in (`"completionReview": true`).

`.rotom.14` hardens Goal persistence, checkpoints, and terminal provider-error handling. `.rotom.13` excludes presentation-only `update_steps` calls from the empty-response and repeated-progress guards; terminal Goal controls must still run alone.

The default product selects **`@narumitw/pi-goal@0.54.4-rotom.14`**, independently maintained in `packages/rotom-goal/`. This is a Goal fork, not a Pi fork.

- Archive: `narumitw-pi-goal-0.54.4-rotom.14.tgz`
- SHA256: `4cb9de1f0c0a14f9022a4c6c311c3fa3603a3dc32ee99eea7bd96eb276ef4c37`
- SHA512 SRI: `sha512-OKNye6z2ZUlwq9gxC4X6nm4jmAvEl/vkqC4GEFqmtyGqKHHkdjKUU58539+mWhejr+zcld3ueUrWWJk9LAsEsA==`
- Upstream: `@narumitw/pi-goal`, License MIT (original notice retained in `package/LICENSE`; provenance in `package/UPSTREAM.md`).
- Source baseline: upstream `0.54.4` source tree (22 TS files), absorbing its stable system-prefix caching, budget-stop, transient-wait quiet retry and stable tool schemas. Entry is `./src/index.ts` because upstream's tarball omits the bundler script needed to reproduce `dist/index.ts`; menus lazily load the existing `@narumitw/pi-tui-kit` dependency. The fork adds automatic continuation, deterministic safety guards, a bounded selected-model file-only completion reviewer, session-bound attempts/usage, and read-only handling of unknown external effects. Historical change details and limits are in `packages/rotom-goal/UPSTREAM.md`. Older Goal archives remain maintenance-only and are not selected by the product.

## Locked Background distribution

The default product selects **`pi-background@0.4.8-rotom.2`**, maintained in `packages/rotom-background/`.

- Archive: `pi-background-0.4.8-rotom.2.tgz`
- SHA256: `0afd2cf5d9c01783cf129f5a1491e0a36908220f2951e74b74513fab2e3e06fe`
- SHA512 SRI: `sha512-UZ0/wwNMqYGgAvIC1ykxS8GIg+YpbNqoFjZWGEKO1Zq02PBNNOKY6XSd9Q9RVkqTMh7arWybznaTRhpt5j4C5w==`
- `.rotom.2`: trims `job_start` and wrapped `bash` `promptGuidelines` by 65% (-1,784 raw bytes) while keeping core routing and auto-background rules.

## Locked SoL-Pi distribution

The default product selects **`sol-pi@0.1.1-rotom.9`**, maintained in `packages/rotom-sol-pi/`. SoL-Pi has no npm release of this build; this archive is packed from that directory.

- Archive: `sol-pi-0.1.1-rotom.9.tgz`
- SHA256: `ab5163f3fd7b723fb239507ea067a948b199cacb59f5627d67b5e7a1c205451a`
- SHA512 SRI: `sha512-PyJ0zYkExm4B0HuMFUFw9E2mQdDwBopX/1uk689Yk+R5yKqzqy162ROBcV5l4KWIZ79xsKXphQ9L52YVtmSJ3Q==`
- `.rotom.9`: accepts string/object `then_run`, adds Evidence-Preserving Reducer diagnostics and JSON extraction, and defaults `compactionOffload` to true.
- `.rotom.8`: raises Reducer `DEFAULT_MAX_OUTPUT_TOKENS` to `8_192` (clamped to `model.maxTokens`) and documents the synchronous foreground `then_run` boundary (no 120s auto-background, no default timeout). `extensions/third-party/sol-pi.ts` now defaults `evidencePreservingReducer` to `false` (`ROTOM_EVIDENCE_REDUCER=1` opts in).
- `.rotom.7`: three-way merge of upstream SoL-Pi `2b791687..2195680` (upstream `0.1.1`): Pi 1.x/codemode support, in-place Observation Pack / Compaction Offload projection, Action Fusion shell settings, OCC fixes, Pi peer floor `>=0.84.2`. Details in `UPSTREAM.md`.
- Upstream: <https://github.com/NVlabs/SoL-Pi>, License MIT (original notice in `package/LICENSE`; provenance in `package/UPSTREAM.md`). Earlier `.rotom.0`–`.rotom.7` details live in `packages/rotom-sol-pi/UPSTREAM.md`.

`pi-context-view@0.8.3` is taken unmodified from the public npm registry and pinned by its registry integrity in `package-lock.json` and `runtime/product-config.mjs`.

All vendored archives: `package.json` keeps the exact version, `package-lock.json` resolves it to the relative archive, and `runtime/product-config.mjs` pins version + integrity; build-time checks and locked npm ci verify archives, which are not duplicated in the product package. Use the same fresh-prefix `npm ci` guidance above; **do not run npm ci over a directory still used by live sessions.**

No npm publication is authorized. Archive scanning and local process tests are not exhaustive security, arbitrary-descendant closure or business-effect verification.
