# Upstream provenance — rotom Background

- Upstream package: `pi-background`
- Repository: <https://github.com/pringled/pi-extensions> (`packages/pi-background`), gitHead `822e576a6e00e9dcae9bb17899c007d2acf7139c`
- Baseline: npm `0.4.8`, tarball integrity `sha512-K89z3LBYy6wyYX56dwDeyF3iit+O/CEOg9Dr9FJQiJpVsm6P1DWDG1tgLOGQ2UVox9f7ftb13SaAsFhhzaa1hA==`.
- License: MIT, Copyright (c) 2026 Thomas van Dongen; original notice retained in `LICENSE`.
- Maintained version: `0.4.8-rotom.5`, a private component of [rotom](https://github.com/bingjiang0611/rotom), not an upstream or npm release.

## What it does

A `bash` command still running after 120 seconds, or after its own `timeout` if that is shorter, moves to the background instead of blocking the turn or being killed. The process keeps running; its output so far and from then on goes to a log. When it exits, Pi gets one message with the exit code and the last log lines and is woken if idle. Jobs started in the same turn are reported together, and a failure is reported at once. `job_start` starts a job directly, optionally waking Pi when an output line matches `wake_on`; `job_status` and `job_stop` inspect and stop jobs. In `-p` and `--mode json` Pi waits for running jobs (30 minutes by default) before exiting. Jobs end with the session: shutdown kills each job's process group.

Tool results and finish messages also carry structured metadata for hosts. `job_start`, and a bash command moved to the background, return `details.id`, `details.log` and `details.job` with `{ id, state: "running" | "exited" | "failed" | "killed", exitCode?, elapsed }`. The `background-job` finish message carries the same `details.job` in its terminal state. `exitCode` is present only when the process produced a numeric exit code (a signal kill or failure omits it), and `elapsed` uses the job-row format (`12s`, `1m30s`, `1h20m`). Tool and message text are unchanged.

## Retained upstream behavior

Everything except the changes below: Pi's own bash definition is wrapped per call with the same shell path and command prefix, a bash replaced by another extension is left alone (jobs then run through it), settings under `background` in Pi's `settings.json` (`jobs`, `exitWait`, `key`) keep their meaning, and `ctrl+b` still moves a running command to the background.

## rotom changes

### `.rotom.0`

- **Split by responsibility.** The upstream 42 KB `extensions/background.ts` exceeds the repository's staged file budget. It is split into `jobs.ts` (record and pure helpers), `through-bash.ts`, `render.ts`, `viewer.ts`, `tools.ts` and the remaining `background.ts`. Moved code keeps its text; three closure variables became one shared `ui` object. The split alone was checked to register identical tool definitions.
- **No retired names.** rotom retired an earlier Background framework whose tools were `bg_run`, `bg_status`, `bg_kill` and whose command was `/bg`; the product refuses to register those names again. Here they are `job_start`, `job_status`, `job_stop` and `/jobs`, with job ids `job1`, `job2`, … (`/job3` opens one). All prompt text refers to the new names.
- **Private logs.** Upstream wrote logs to a shared `<tmp>/pi-bg` with default permissions, readable by every local user on Linux. Logs now live in a per-user `<tmp>/pi-background-<uid>` directory that must be a plain 0700 directory owned by the user, and each log is created fresh with `O_EXCL | O_NOFOLLOW` and mode 0600. A wrong directory is refused, never repaired. When no private log can be created, Pi's bash is not wrapped (a warning says why) and `job_start` fails with the reason; a command that reaches its hand-off point without a usable log stays in the foreground, as Pi's own bash would run it.
- `MovedToBackground` declares plain fields instead of TypeScript parameter properties, so Node's type stripping can run the tests.

### `.rotom.1`

- **Sidebar status for running jobs.** Herdr has a closed set of agent states (`idle`, `working`, `blocked`, `done`, `unknown`), and a pane whose agent is idle while jobs still run reads `idle` there. Such a pane now reports a display-only state label through `herdr pane report-metadata`: `● 1 job · job2 3m31s`, repeated every 30 s for the elapsed time and the 120 s TTL, cleared when the last job ends or the session shuts down. Labels cover `idle`, `done` and `working` only, so a blocked pane keeps saying so, and waits, notifications, and rollups keep using the semantic state. It runs only inside a Herdr pane (`HERDR_ENV=1`), and its source id `pi-background:herdr` is separate from `pi-subagents:herdr`, so neither clears the other's labels. Packed as the vendor archive `pi-background-0.4.8-rotom.1.tgz`; `runtime/product-config.mjs` pins it by integrity.

### `.rotom.2`

- **Concise tool prompt guidelines.** Trimmed `job_start`'s 10-item `promptGuidelines` in `extensions/tools.ts` down to 4 concise, load-bearing guidelines (use `job_start` for >30s commands, use `wake_on` only for mid-run pattern wakeups, never poll/sleep in bash, output goes to private log without redirection) and shortened the wrapped `bash` auto-background guideline in `extensions/background.ts` while preserving all runtime behavior.

### `.rotom.3`

- **Labels cover `unknown` too.** A local Herdr manifest rule can classify a pane whose job rows are visible as `unknown`; the reporter labelled only `idle`, `done` and `working`, so exactly those panes fell back to a bare state word and lost the job text.

### `.rotom.4`

- **The Herdr label reporter is removed.** `extensions/herdr.ts` and its wiring are gone, so Background writes no pane metadata at all. What a pane shows while a job runs is now decided entirely by Herdr's own agent-detection manifests, where a local rule can match the visible `⏵ job85 …` rows. That takes the component out of Herdr's presentation, but Herdr then only sees jobs it can see on screen: a hidden or scrolled-away row no longer shows up, and the sidebar loses the job id, count or elapsed time the label carried.

### `.rotom.5`

- **Running jobs named by a task step leave the jobs row.** The component publishes running jobs on `Symbol.for("pi-background.running")` (`list`, `subscribe`, `open`, `nudge`). The task list reads that and, when it is already showing a job under the step that names it, publishes the id on `Symbol.for("pi-tasklist.claimedJobs")`. The jobs row omits claimed ids so the same job is not painted twice. A job the task list is not showing stays on the jobs row.

## Verification

`npm test` runs against the product Pi fork with a faux model and real bash, no network or provider call: private log creation and refusal (symlink, permissive mode), the renamed surface, `job_start` exit reporting and wake-up, a `bash` command handed off at its timeout and finishing in the background, `job_stop` killing the process group without another turn, and session shutdown killing a running job. With the upstream log code restored, the privacy assertion fails.

Not verified: interactive TUI behaviour (jobs line, `/jobs` viewer, `ctrl+b`), Windows, and any real-model effect on how often or how well the model uses background jobs.
