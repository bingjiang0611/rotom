# Task protocol (host RPC v1 additions)

Rotom's `pi-subagents` extension already answers host requests on
`subagents:rpc:v1:request` and emits `subagents:rpc:v1:ready` at session start.
This page documents the additions a host can use to read task state, follow
result delivery, inspect one task, and keep an idle-but-busy session alive.

Everything below is additive. Hosts that never send `snapshot`/`inspect` and
never listen for the delivery event behave exactly as before. Capabilities are
declared per feature in the ready payload — do not infer support from a version
number alone:

```json
{
  "snapshot": {"version": 1},
  "resultDelivery": {"version": 1},
  "inspect": {"version": 1},
  "events": {"delivery": "subagents:rpc:v1:delivery"}
}
```

Sanitized, rerunnable samples live in `test/fixtures/protocol/`. Rebuild them
with the shipped builders:

```sh
ROTOM_PI=<pi cli.js> node --experimental-strip-types scripts/emit-protocol-fixtures.mjs test/fixtures/protocol
```

`test/protocol-fixtures.test.mjs` fails when the committed samples drift.

## `snapshot`

Request params: `{}` or `{"id": "<runId>"}`.

Reply data:

```ts
{
  sessionId: string;
  revision: number;   // monotonic per session; advances only when the observed data changed
  complete: boolean;  // true only for the returned scope
  tasks: Task[];
  deliveries: Delivery[];
}
```

Task fields: `runId`, `attemptId` (stable identity of one attempt, not the
run), `kind` (`subagent` | `workflow` | `step`), `state`
(`queued` | `running` | `paused` | `complete` | `failed` | `stopped` |
`rejected`), `label`, `canInspect`, `canStop`, and optional `parentId`,
`childId`, `toolCallId`.

Optional evidence-only metadata (all additive; older hosts may ignore it):

- `displayTitle`: an independent public title, chosen from an explicit
  workflow step label/phase, a proven agent role, or a stable step ordinal
  (`Step N` for a workflow step). It never contains prompt text, and a
  redacted placeholder never replaces a real title. When no title can be
  proven it is absent; hosts fall back to `label` or the run id.
- `agentName`: the proven primary agent role for the task (active or first
  step agent, or the single result agent). Multi-agent runs expose the
  primary role here; step tasks carry their own.
- `modelAttempts`: per-attempt model evidence in attempt order:
  `{ model: string; success: boolean; error?: string; usage?: Usage }`.
  `error` is sanitized and bounded. `usage` (`input`, `output`, `cacheRead`,
  `cacheWrite`, `cost`, `turns`) is present only when all fields are proven
  numbers; absent usage is not zero. Each attempt owns its own usage — the
  snapshot never adds attempts from different tasks or steps. Live workflow
  parents omit `modelAttempts` because their step tasks carry them; a
  result-only workflow task (no synthesized step tasks) keeps them on the
  parent.
- `label` keeps its existing non-prompt shape: an explicit step label or a
  proven agent role. A redacted placeholder is never used as a public name.

- A task absent from the list is not proven terminal; it only means this scope
  has no evidence for it.
- `complete: false` means the returned `tasks`/`deliveries` are truncated, or
  some active-run marker/status could not be read. It never means "more
  requests will fix it".
- Capability booleans are conservative: `canStop` is true only for a
  top-level single-run task whose authoritative status says `running` in the
  current session. Workflows, children and unknown state report `false`.
- The call is read-only. It does not reconcile stale pids, repair replay
  records, publish result files or start any tool operation.

## Result delivery (`subagents:rpc:v1:delivery`)

Delivery records ride in the snapshot and are announced on the delivery event:

```ts
{
  sessionId: string;
  deliveryId: string;          // deterministic for (session, members)
  members: { runId: string; attemptId: string }[];
  owner: "native" | "intercom" | "none";
  phase: "pending" | "accepted" | "failed" | "unknown";
  revision: number;
  receiptId?: string;
  nativeTurnId?: string;
}
```

- Recovery that re-observes the same members reuses the same `deliveryId`.
- `accepted` means Pi accepted the completion message for this session (queued
  for display and, when `triggerTurn` was requested, the next native turn). It
  does not prove that the model consumed it or that the task succeeded.
  `receiptId` is Rotom's opaque acceptance proof, not a turn id. `nativeTurnId`
  is filled only when a real turn id is available; Rotom currently never
  reports one, so its absence is normal and must not be read as "no
  continuation" or used to trigger a second turn.
- `owner: intercom` is used only when the host negotiated intercom delivery;
  Rotom otherwise reports `native`. `owner: host` is never reported in v1.
- A pending record becomes `unknown` when the extension shuts down before the
  result reached its consumer. There is no synthetic accepted state.

## Terminal evidence: authority, timing and recovery

| Evidence | Authority | Window | Recovery |
|---|---|---|---|
| `status.json` (`state`) | Authoritative task state (`complete`, `failed`, `stopped`, `rejected`) | async retention (30 days) | `snapshot({id})` / `inspect` while the run directory exists |
| active marker (`.active-runs/<runId>`) | Discovery of active work only; released when the run becomes terminal | active lifetime | `snapshot({})` lists active memory jobs and markers only |
| `subagent:async-complete` event | Terminal completion payload, emitted after the notification was accepted | live subscribers only | re-query by id; read the persisted `subagent-notify` message |
| `snapshot({})` | Active scope (memory jobs + active markers) | — | absence is not terminal; query known ids |
| `snapshot({id})` | Terminal detail while artifacts remain | async retention (30 days) | `not_found` after retention |
| `subagents:rpc:v1:delivery` | Delivery phase only (`pending`, `accepted`, `failed`, `unknown`) | ledger bounded to 50 records per session | `accepted` ≠ success; `pending` → `unknown` at shutdown |
| session-liveness `isActive()` | Pending extension work only | continuation promise TTL 15 minutes | not a task state; the host turn's own activity is tracked by the host |

A host that missed the live event should query `snapshot({id})` for the run ids
it already knows (the launch receipt carries one) or read the persisted
`subagent-notify` message. It must not infer a terminal state from absence and
must not replay or re-trigger a turn. The captured Scry sessions show a parent
assistant reply 1.2–2.3 s after the notification; that timeline is replayed by
`test/lifecycle-replay.test.mjs`.

## Completion notification correlation

`subagent:async-complete` events and persisted `subagent-notify` messages carry
correlation metadata so a host can match a notification to a snapshot task:

- A single `subagent-notify` message puts `runId?`, `childId?`, `attemptId?`,
  `displayTitle?`, and `agentName?` on its `details` alongside the renderer
  fields. `childId` is the child-scoped id when the producer distinguishes it
  from the canonical run id (for example a detached foreground child
  `${runId}:${index}`); keeping both preserves the parent/child relation, and
  saved full-output files use `childId ?? runId` so siblings sharing a run id
  do not collide. `attemptId` is the same durable attempt identity used by
  `snapshot` and the delivery ledger; a foreground completion without durable
  status omits it. `displayTitle` prefers the durable result title, then an
  explicit label, then the single proven role; `agentName` never reports a
  composite `chain:`/`parallel:` label as one role.
- A grouped `subagent-notify` message carries
  `details: { items: [{ agent, status, runId?, childId?, attemptId?, displayTitle?, agentName?, source? }] }`.
  Grouped items are correlation-only references and contain no result text; the
  message body holds the bounded preview.
- `subagent:async-complete` event data carries the same `attemptId` next to
  `runId`.

A notification without a matching `runId`/`attemptId` must stay unassociated:
do not guess from agent name, timing or log path. Notifications never carry
the raw task prompt.

## `inspect`

Request params: `{"id": "<runId>", "childId"?: string, "lines"?: number}`.
The reply keeps the existing `pi-subagents.inspect-reply` v1 shape
(`kind`, `version`, `requestId`, `asyncId`, `status`, `label`, optional
`task`, `messages`, `finalOutput`, `truncated`).

- `lines` is clamped to 1–200 (default 100). Task and final output are bounded
  (2 KB / 8 KB) and mark `truncated`.
- Session matching still applies: a run owned by another session returns
  `foreign_session`.
- Inspect is strictly read-only. It does not reconcile stale runs, delete
  expired replay records, promote result files or create input. A terminal run
  still reports its final output from the result or completion replay.

## `stop`

Unchanged request: `{"id": "<runId>"}`. A `stopping` reply means the request was
accepted, not that the process is gone. Rotom only stops a confirmed
top-level async run of the current session; workflows and runs recovered
without a live owner are refused with an explicit error.

## Session liveness

When the host process publishes the community registry
`Symbol.for("@agegr/pi-web/session-liveness/v1")` with `version: 1`, Rotom
registers one provider per real session:

```ts
{ name: "pi-subagents", sessionId, sessionFile?, isActive(): boolean }
```

`isActive()` is synchronous and in-memory. It is true while Rotom owns work
that has not reached its consumer: queued/running async jobs, foreground
controls, an undelivered result, a held notification batch, a pending delivery
record, or a native continuation turn that was promised but has not started
(bounded by a 15-minute TTL).

Rotom never installs or overwrites the registry. Without a compatible
registry the lease is inert and the standalone CLI/TUI is unchanged. The lease
is released on session shutdown/reload.
