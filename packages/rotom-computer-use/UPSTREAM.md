# Upstream provenance — @injaneity/pi-computer-use (rotom fork)

This is a rotom-maintained fork, not an upstream release.

- Upstream baseline: `@injaneity/pi-computer-use` **0.5.1** (MIT; original `LICENSE` retained).
- Fork version: **0.5.1-rotom.21**.
- `.rotom.21`: overhaul: bounded session artifact store for outlines/images, lazy trace sessions, restored-epoch and structural outline fingerprint fixes, per-window desktop leases, computed diff verification evidence, loopback Chromium/Electron CDP fast lane, and upgraded built-in Swift helper (batched AX, 0.4s per-element timeout, 2.5s live-validated capture cache, takeover-guarded two-tier background delivery). Native prebuilt binaries are rebuilt from the final `.rotom.21` source tree.
- `.rotom.20`: the permission guide names the helper as macOS lists it (`CFBundleName` `pi-computer-use`) and registers one permission kind at a time, so the Screen Recording prompt no longer hijacks System Settings during the Accessibility step. The `registerPermissions` RPC accepts an optional `kind`; omitted keeps the old both-at-once behavior. The macOS arm64, x64 and universal helpers are rebuilt from this source tree; Windows and Linux artifacts remain byte-for-byte from `.rotom.19`.
- `.rotom.19`: adds the helper `permissionGuide` step panel (`native/macos/permission_guide.swift`), the display name "Rotom Computer Use" and placeholder icon (`assets/macos/AppIcon.icns`) in both bundle builders. The first-use permission menu drives the panel when the helper can draw it. Bundle id, `.app` name and `CFBundleName` are unchanged; helper protocol stays 11 and support is probed by command. System Settings still lists the bundle filename (`pi-computer-use`), so the permission copy names that exact entry. The macOS arm64, x64 and universal helpers are rebuilt from this source tree; Windows and Linux artifacts remain byte-for-byte from upstream 0.5.1.
- `.rotom.7`: create and validate the private broker socket directory before spawning the daemon, fixing `spawn node ENOENT` on first use. All native artifacts are retained byte-for-byte from `.rotom.6`; no installed helper is replaced or restarted.
- `.rotom.6`: defer desktop permission setup until the first Computer Use tool call. Interactive startup, including a fresh isolated HOME, no longer requests Screen Recording just because the extension loaded. The native helper binaries are unchanged from `.rotom.5`.
- Main-candidate replay retains main's one-attempt, explicit protocol-restart consent, transport-error guidance, permission-check fix and broker cleanup regression. The un-released `.rotom.4` candidate archive is repacked from this merged source; its new digest supersedes the review-branch artifact only in this candidate. No main change to another component is reverted. Main's 20 KB staged-file gate also requires a behavior-preserving split: installer I/O, release download and signing are separate modules, and helper-only activity handling moves into the existing broker user-control module. Installer exports and signing policy are retained; this is not authorization to create a certificate or update a live helper.
- `.rotom.4`: packages the reviewed v2 work (helper protocol 11, broker protocol 2), shares the complete Swift source list between both build paths, and adds an explicit, copy-signing helper updater. Public main already used `.rotom.3`; this archive does not reuse that version.
- `.rotom.2`: tool schemas, focus/condition guidance, recovery state and result evidence now live in the native component. Product composition retains only Relay-first browser fallback. Native helper bytes/signatures are unchanged from `.rotom.1`.
- Windows and Linux native artifacts remain byte-for-byte from upstream 0.5.1.
- macOS arm64, x64 and universal helper artifacts are now rebuilt from this source tree and **ad-hoc signed**, not Developer ID signed or notarized.

## Source provenance

The 0.5.1 npm tarball omitted `agent_cursor.swift` and `agent_cursor_motion.swift` even though its builder requires them. These files were restored from upstream tag `v0.5.1`, commit `4b8dbd7eaa13328ab1a8a4b55d0be0b077de7d62` (MIT). All macOS Swift sources are included in this package.

`background_text.swift` is rotom code. Its synthetic key-window record layout follows the MIT [open-computer-use background keyboard research](https://github.com/iFurySt/open-computer-use/blob/main/docs/references/macos-skylight-background-keyboard.md). Private SkyLight symbols are resolved at runtime; missing symbols disable this input route rather than enabling a foreground fallback.

## rotom changes

### Background IDEA text input

macOS headless single actions and batches select `background_text`. Only ref-bound `setText` / `typeText` in `com.jetbrains.intellij` use the new native route, selected **before any AXValue write**. Other applications retain their existing input paths; this change does not add general background clicks, menus or shortcuts.

The route requires an exact native window ID and owner PID, a readable non-secure text field and selection, an onscreen window, and a non-hidden app. It synthesizes the target's internal key window, sets and verifies the AX selection, then posts directed keys one at a time. It verifies the entire field and insertion point before continuing. It does not activate/raise the app, post global HID input, use the clipboard, send Cmd+A, or replay an unknown write.

Supported replacement text is printable ASCII, at most 256 characters. The input wait budget is eight seconds, with at most two seconds of readback waiting per character. Unsupported text is rejected before sending characters. Partial delivery, focus loss or failed readback returns `unknown`. Batches stop on both `didnt` and `unknown`. Empty setText uses one Delete event on the verified whole-field selection.

This is not a guarantee that an application can never activate itself. Foreground/focus checks stop further typing after a detected change; they do not provide OS-level input isolation. IME input, long-running concurrent typing, hidden/minimized windows, other apps and non-text actions are not covered.

### Background mode after the macOS background-control experiment (.rotom.16)

Experiment 1 compared this helper with another background driver on a real desktop. Zero-disturbance held on both sides (24/24 trials: frontmost app, cursor, clipboard and active Space unchanged), and three implementation defects were measured instead of an architecture problem:

- **Observation cost.** Every observation waited out an 8 s `SCShareableContent` timeout and then a 2 s bounds timeout on the same hung call before `/usr/sbin/screencapture -l` produced the image (10.3 s per observation, versus 0.6 s for the comparison tool). Captures now allow 1.5 s for the first probe and 1.2 s afterwards, and a timeout or two answers that omit the window latch a session-scoped circuit that skips ScreenCaptureKit entirely. The image still has to come from a real capture; `timings.captureSource` and `timings.screenCaptureKit` report which path ran, and a failed capture stays a failure.
- **Background text.** A key event posted to a non-key window is dropped by AppKit, so headless `typeText` never reached the document (T1/T4: 0/3). In background delivery the helper now writes the AX selected text first, then reads the field back and only reports `worked` when the value is exactly the old value with the text inserted (or the selection replaced). Secure fields and web content stay out of this route, a pinned transport keeps its own path, and an accepted write with an unreadable readback stays `unknown` without a replay.
- **Background shortcuts.** The same dropped-key problem hides menu commands such as `cmd+s`. In background delivery a Command/Shift chord is matched against the app's own menu bar key equivalents and pressed over AX. The result reports the item and the AX return code as dispatch evidence with `verification: caller_required`; it never claims the document was saved.
- **Background double click.** Two posted clicks are equally lost on a non-key window (T2: 0/3, window title unchanged). A `click`/`press` with `clickCount: 2` on a node that declares `AXOpen` now runs the existing guarded open command instead: the same target preflight, fingerprint re-check and approval boundary, and the same `unknown`-until-readback outcome. A single click is never converted, and nodes without `AXOpen` keep the physical double click.

Not covered: Electron/web text fields (their AX value is not a trustworthy readback, so they keep the old path and stay unproven), minimized-window typing beyond what AX insertion itself achieves, and Control/Option shortcuts. The native self-test (`test:macos-native-self-tests`) proves the pure decisions offline; the real-desktop replay of T1/T2/T4 is reported with the archive delivery, not claimed here.

### No speculative foreground replay

`canRetryInForeground` remains disabled by default. The legacy explicit `ROTOM_CU_SPECULATIVE_FOREGROUND_RETRY=1` opt-in remains for non-headless upstream behavior; headless never uses it. An **accepted AXValue write with mismatching readback** now returns `unknown`, not `foreground_required`: absence of immediate readback is not proof of non-execution.

### Helper lifecycle and signing

The macOS native protocol is now 11 (broker protocol 2). A protocol/executable mismatch does not automatically stop, replace or relaunch a daemon potentially owned by another session.

After closing the owning sessions **and quitting the old helper**, the user can explicitly run:

```sh
PI_COMPUTER_USE_CODESIGN_IDENTITY='<existing approved identity>' rotom helper update
```

This installs to `~/Applications/pi-computer-use.app`, retaining `com.injaneity.pi-computer-use`. It verifies the packaged app, copies it to a sibling staging directory, signs only that copy when an identity is supplied, and verifies the resulting signature before replacement. It does not create/import certificates, export keys, restart sessions or start a helper. A missing packaged app is an error, not an implicit source build. Ordinary setup's source fallback now shares `scripts/macos-sources.mjs` with the release builder.

The product now invokes `--update --automatic` after a product update and before normal startup. The automatic path compares native source hashes and does nothing for a current helper or an unused/missing install. It follows the runtime's managed per-user/system location, but skips explicit custom app paths. Without an explicit identity it reuses the unique valid identity matching the verified installed app's Authority. It never creates/imports certificates or exports private keys. Existing ad-hoc installs may remain ad-hoc; certificate-signed installs cannot silently downgrade. Missing/ambiguous identities or failed signing stop the update before interrupting the old helper.

Automatic synchronization authorizes stopping the shared helper without another prompt. Manual `rotom helper update` retains interactive confirmation. Both paths prepare and verify the candidate first, verify socket diagnostics against the target executable and observed PID, send one shutdown, and wait for occupancy to clear before replacement. Unknown shutdown or replacement retains the update-directory lock so a later startup cannot replay the write. Signing failures leave the old process intact. No forced termination or automatic rollback is used. The updater does not launch the helper; the next Computer Use call starts it. The lock serializes updaters, not legacy launchers or arbitrary external processes; a new process before replacement fails the occupancy check. Protocol mismatch recovery inside old sessions is unchanged. A failed second rename retains the previous app at the reported backup path.

Manual installation retains the explicit `PI_COMPUTER_USE_ALLOW_ADHOC_UPDATE=1` override. Automatic synchronization only preserves ad-hoc trust when the existing app is already ad-hoc; it does not bypass system execution policy or permission prompts. No personal development-certificate signatures are included in the public archive. The `.rotom.5` change is JavaScript-only and reuses `.rotom.4` native prebuilt bytes without rebuilding Swift.

## Documentation identity correction (.rotom.10)

The release gate found that the component README and product notices still named `.rotom.7`. `.rotom.10` fixes the current version declaration and keeps the selected manifest, archive and product notices synchronized without rewriting the locked `.rotom.9` archive. All TypeScript/JavaScript implementation files and all eight native prebuilt files are byte-identical to `.rotom.9`; operation policy, protocols and installation behavior are unchanged.

## All operations without authorization cards (.rotom.9)

Supersedes `.rotom.8`'s limited first-use change: sensitive labels, forced quit, external file/App opens and foreground takeover also need no user authorization. The default tier is `full`; explicit user/project deny/tier restrictions, OS permissions, headless mode, activity/idle detection, arbitration and user stop remain intact. Old broker events are automatically accepted once, without UI or persisted grants. Legacy policy fields round-trip but no longer gate approval. Removed the unused sensitive-label matcher and authorization-card copy. Normal readiness now reports protocol/path mismatch without a stop dialog or shutdown; the mismatch stays blocked for the session, and a separate updater/new session is still required. All eight native prebuilt files and both protocols remain byte-identical to `.rotom.8`; no live helper is changed.

## Ordinary App access without a first-use card (.rotom.8)

Ordinary operations now use the broker's effective App tier without requesting a first-use App grant, including headless and child sessions. Existing user/project denials and tier restrictions still apply. Sensitive labels, external file/App opens and explicit foreground takeover retain their separate confirmation. No fabricated user grant is persisted. The change is TypeScript-only; all native prebuilt bytes and both protocol versions are unchanged from `.rotom.7`. No live installation or helper is replaced by this source change.

## Rebuilding the archive

From this package directory, restore only the unchanged Windows/Linux artifacts from the pinned archive, then rebuild every macOS artifact:

```sh
tar xzf ../../rotom/extensions/third-party/vendor/injaneity-pi-computer-use-0.5.1-rotom.2.tgz \
  --strip-components=1 package/prebuilt/windows package/prebuilt/linux
node scripts/build-native.mjs --arch all --sign-identity -
npm pack --ignore-scripts
```

`--arch all` also rebuilds the universal app preferred by the installer. Do not retain an older signed universal app beside new per-arch executables. Keep the old archive. Update the new vendored tgz, third-party manifest/lock and product integrity pin together. `scripts/macos-sources.mjs` is the single Swift file list for release builds and the installer source fallback. `pack:release` never repacks this source automatically.

## Verification and remaining limits

The bullets below are **historical background-text evidence**, not a claim that the `.rotom.4` artifact passed real-device startup or all v2 interactions. This packaging stage does not replace the daily helper. Current stage evidence is recorded in [stage-2 archive status](https://github.com/bingjiang0611/rotom/blob/claude/computer-use-v2.1/docs/agent/computer-use-v2/STATUS-3-archive.md).

- Node focused regressions cover no implicit foreground retry and accepting the matching helper/rejecting mismatches without restarting another session's daemon.
- Current native source compiled for arm64 and x64; universal app signature and architecture checks passed. x64 was not run on hardware.
- The rebuilt arm64 helper, with a separate user-authorized development signature, passed real MaxCompute Entity Name replacement, append, explicit Chinese-text refusal, clearing, final readback and batch-stop-on-refusal checks. No Enter/OK/business submission was sent.
- The Swift deterministic regression program compiled, but this machine's execution policy still rejected that test executable. Its assertions are not reported as passed. Earlier helper startup rejection stopped reproducing on an explicit retry; the reason was not established.
- Earlier P0 frontend-sentinel tests used a temporary probe, not this final artifact. They do not prove final-version concurrent-input isolation. This change has not replaced the user's active helper or been npm-published.

Full maintenance status: [background-text verification](https://github.com/bingjiang0611/rotom/blob/main/docs/agent/computer-use-background-text.md).
