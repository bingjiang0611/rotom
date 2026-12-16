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
- `accepted` is written only after this runtime actually delivered the result.
  `receiptId` is Rotom's opaque acceptance proof; `nativeTurnId` is set only
  when the host reports a real turn. There is no synthetic accepted state.
- `owner: intercom` is used only when the host negotiated intercom delivery;
  Rotom otherwise reports `native`.
- A pending record becomes `unknown` when the extension shuts down before the
  result reached its consumer.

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
