# ADR: CGVirtualDisplay background capture (rejected vs. deferred)

- Status: Proposed / deferred (not implemented in Lane 6)
- Date: 2026-12-23
- Scope: macOS Computer Use background observation for Electron/Chromium windows

## Context

Observing a Chromium/Electron window through AX can take 10–33 s when a window is
occluded, minimized, or rendering offscreen, because the accessibility walk forces
the app to materialize its tree. The 2026-12-23 plan asks for **< 300 ms** Electron
observation and **< 100 ms** when a loopback CDP endpoint exists.

Three candidate paths exist on macOS:

1. **Loopback CDP** (implemented): when the app exposes `--remote-debugging-port`, read
   the DOM/AX tree directly over `127.0.0.1` without focus or window capture. Fast,
   read-only, zero new entitlements, but requires the app to run with a debug port.
2. **Private `CGVirtualDisplay` + ScreenCaptureKit** (this ADR): create a virtual
   display, mirror or move the target window onto it, capture frames without
   touching the physical display, then OCR/AX for observation.
3. **Swift helper AX + one-shot screenshot fallback** (current default): no new
   system surfaces, but occluded Electron apps remain slow.

## Decision

**Do not ship `CGVirtualDisplay` in Lane 6.** Prefer the CDP fast lane for
Electron/Chromium windows and keep the AX + ScreenCaptureKit fallback for apps
without a debug endpoint. Revisit only if a real workload still misses the 300 ms
budget for non-CDP Electron apps.

## Why not `CGVirtualDisplay` now

- **Private API risk**: `CGVirtualDisplay` and its class cluster are undocumented
  private CoreGraphics symbols. App Store / notarized helper distribution and OS
  updates can break or reject them; the helper protocol (v11) would gain a hidden
  dependency with no public contract.
- **Permission and privacy surface**: mirroring a window to a virtual display
  requires Screen Recording (already required) plus window management rights that
  can steal or rearrange user windows. Moving a user's window is a visible side
  effect even when capture itself is background.
- **Correctness**: a virtual display changes window geometry, scale factor, and
  backing scale, invalidating AX frames, refs, and screenshot coordinates unless
  remapped. This risks breaking the observation-bound contract for a latency win
  that CDP already delivers for the main target class.
- **Evidence gap**: this host has no live L2/L3 verification for virtual display
  capture. Shipping it unverified would violate the local-execution contract that
  external effects and device authorization cannot be replaced by unit tests.

## Consequences

- Electron/Chromium apps with a loopback CDP endpoint use the CDP fast lane in
  `observe_ui`, `search_ui`, and `act_ui` (< 100 ms typical; discovery is read-only
  from `PI_COMPUTER_USE_CDP_PORT(S)` or process `--remote-debugging-port` args and
  only loopback endpoints are contacted).
- Apps without a CDP endpoint keep the Swift helper path (AX capture, with
  `mode: "semantic"` sending `includeImage: false` to skip ScreenCaptureKit and
  image encoding).
- The optional `cua-driver` embedded backend can later provide its own background
  capture strategy without changing the tool contract; the selector falls back to
  the Swift helper when the binary is absent.

## Revisit criteria

Re-open this ADR only when all of the following hold:

1. A live macOS L2/L3 test demonstrates < 300 ms observation for a non-CDP
   Electron app with the window occluded on another Space.
2. The helper can create/destroy the virtual display without moving, resizing, or
   reordering any user-visible window (or with explicit user consent).
3. Ref geometry and screenshot coordinates remain observation-bound and are
   validated against the physical display scale.
