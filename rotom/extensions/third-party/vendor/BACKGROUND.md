# Locked Background distribution

The default product selects **`pi-background@0.4.8-rotom.0`**, maintained in `packages/rotom-background/`. It has no npm release of this build; the archive is packed from that directory (packing twice gives identical bytes). The general rules for vendored archives in [README.md](README.md) apply.

- Archive: `pi-background-0.4.8-rotom.0.tgz`
- SHA256: `27eb4160bda7f2a8e4f137f57e767646202eeb879419080fdab45375fd80211a`
- SHA512 SRI: `sha512-iuw+1eWSjhsgmOCHHY/raekk00L8MgCqB7uf9th3z11HrLy6cFiViijOopB97yRTWkUpeFZhPDFZWTevmDoWFA==`
- Upstream: `pi-background@0.4.8` (<https://github.com/pringled/pi-extensions>, `packages/pi-background`), License MIT (original notice in `package/LICENSE`; provenance in `package/UPSTREAM.md`).
- `.rotom.0`: the upstream file is split by responsibility; the retired Background names are not reused (`job_start`, `job_status`, `job_stop`, `/jobs` instead of `bg_run`, `bg_status`, `bg_kill`, `/bg`); job logs move from a shared `<tmp>/pi-bg` to a per-user 0700 directory with fresh 0600 files, and an unusable directory leaves bash in the foreground instead of moving commands. `extensions/third-party/index.ts` loads it unless `ROTOM_BACKGROUND=0`.
- Tests: the component's 8 tests run against the product Pi fork with a faux model and real bash; `extensions/third-party/background.test.ts` checks the product surface. On 2026-12-07 one macOS machine reran these and drove the real product with Qoder dfmodel: timeout hand-off, `wake_on`, `job_stop`, process-group cleanup on exit, 0700/0600 logs, refusal of a 0755 directory, `-p` exit wait, `ROTOM_BACKGROUND=0`, the Codemode boundary, and the TUI jobs line, `/jobs`, `/job1` and `ctrl+b` with real keys in a pty (screen text, not a desktop terminal). Windows and the effect on how a real model uses jobs are unmeasured.
