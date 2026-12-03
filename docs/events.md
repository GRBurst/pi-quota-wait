# Events: `quota-wait:v1`

quota-wait tells the rest of the process about its waits: each waiting
session emits events on its own event bus, and a process-wide registry lists
the active waits and delivers every session's events. pi-economics' token
meter writes them as log lines; a router can tell a waiting session (busy
until its `end`) from a stuck one. The types live in
`extensions/quota-wait/core/events.ts`, which imports nothing: copy them.

## The contract

```ts
export const CHANNEL = "quota-wait:v1";

export type WindowId = "5h" | "7d";
export type Source = "failure-headers" | "episode" | "last-known" | "usage-probe" | "restart-record";
export type Mode = "hold" | "restart";
export type Role = "lead" | "follower";
export type CancelReason = "abort" | "model-switch" | "shutdown" | "command" | "superseded";
export type SkipReason = "beyond-max-wait" | "no-reset" | "loop";

type Base = { v: 1; ts: string /* ISO */; sessionId: string; provider: string; model: string };
type Reset = { window: WindowId; scope?: string; resetAt: string /* ISO */ };

export type QuotaWaitEvent =
  | (Base &
      Reset & {
        type: "start";
        waitId: string;
        wakeAt: string;
        source: Source;
        role: Role;
        mode: Mode;
      })
  | (Base &
      Reset & {
        type: "end";
        waitId: string;
        waitedMs: number;
        rearms: number;
        role: Role;
        mode: Mode;
        outcome: "resumed" | "cancelled";
        reason?: CancelReason;
      })
  | (Base & Partial<Reset> & { type: "skip"; reason: SkipReason });

export type ActiveWait = {
  waitId: string;
  sessionId: string;
  provider: string;
  model: string;
  window: WindowId;
  scope?: string;
  resetAt: string;
  wakeAt: string;
  since: string;
  role: Role;
  mode: Mode;
};

// `globalThis.__quotaWait_v1`, frozen: present only while quota-wait is enabled.
export interface QuotaWaitRegistryV1 {
  readonly version: 1;
  waits(): readonly ActiveWait[];
  subscribe(fn: (e: QuotaWaitEvent) => void): () => void;
}
```

`ts`, `resetAt`, `wakeAt` and `since` are ISO times. An optional field is
left out, never `undefined`.

### `start`: a wait begins

- `window`, `scope`: the exhausted window (`5h`, `7d`; `scope` names a
  per-model window, such as a weekly limit of one model family).
- `resetAt`: when the provider resets it; `wakeAt`: when the session tries
  again (`resetAt` + `marginMs` + jitter, see [settings](settings.md)).
- `source`: where the reset came from. `failure-headers`: the failed
  response's rate-limit headers. `episode`: another session of the process
  already waits for this window. `last-known`: the last reading seen before
  the failure (at 99 % or more). `usage-probe`: the provider's usage endpoint
  (`usageProbe`). `restart-record`: an open record found when the session
  started again.
- `role`: `lead` is the one session of the process that tries first at the
  wake time; `follower`s go after the lead succeeds, `staggerMs` apart, or
  `leadTimeoutMs` after it went if it gives no answer. A lead that fails again
  re-arms everyone for the new reset.
- `mode`: `hold` (a run's failed turn is held and resent at the wake) or
  `restart` (an idle session started again after a quit or a crash waits to
  resume its interrupted run, with `resumeAfterRestart`).

### `end`: a wait ends

- `outcome`: `resumed` (the session tried again) or `cancelled` (it settles
  with its error, as pi would have without quota-wait).
- `reason`, present iff `cancelled`: `abort` (Esc, or an RPC `abort`),
  `model-switch` (the session changed its model), `shutdown` (pi quit or was
  terminated), `command` (`/quota-wait cancel`), `superseded` (the user typed
  before a restart waiter resumed).
- `waitedMs`: from the `start` to the end. `rearms`: how often the reset moved
  (a lead that failed again). `resetAt` is the final reset.

### `skip`: quota-wait will not wait

`reason`: `beyond-max-wait` (the reset is further than `maxWaitMs`; the
window fields say which), `no-reset` (a rate limit without a reset time, and
no usage probe or a failed one), `loop` (`maxWaitsPerRun` waits in this run
already). pi then fails the run as it would without quota-wait; a router may
switch the model.

## Invariants

- Each `start` has at most one `end` with its `waitId`.
- `end.resetAt` is the final reset after the re-arms; `wakeAt ≥ resetAt`.
- `reason` is present iff `outcome` is `cancelled`.
- At most one `skip` per run and reason.
- An aborted hold's `end` is deferred until the abort is told from a quit (an
  Esc settles the run, a quit tears the session down): it carries the abort's
  `ts` and `waitedMs`, and is emitted up to 2 s after the aborted run
  settles, or earlier at the next input or shutdown; the abort's `ts`
  precedes the settle.
- A process killed outright (SIGKILL, a crash) emits no `end`; its open
  `start` stays open in a log.

## Transports

- **Session bus**: `pi.events.emit("quota-wait:v1", event)` in the waiting
  session. pi's bus is per session (a subagent child has its
  own), so it carries that session's own events only; the session's meter
  reads it.
- **Process registry** `globalThis.__quotaWait_v1` (`QuotaWaitRegistryV1`):
  `waits()` is a frozen snapshot of the active waits; `subscribe(fn)`
  delivers every event of every session in the process, the main session's
  included, synchronously and after the session bus; a subscriber that
  throws is isolated; the returned function unsubscribes. The registry
  appears at the first `session_start` with quota-wait enabled and never
  while it is off: its presence says quota-wait is installed and on.
  Internals live under another key and are not part of the contract.

A consumer that watches the whole process (a router in the main session)
uses `subscribe` for events and `waits()` to seed its active set, and does
not also listen on the bus: the main session's events would count twice, and
a child's never reach the main's bus. Extension load order is not fixed, so
it reads `__quotaWait_v1` lazily (at its first decision, or again at
`before_agent_start`), not only in its own `session_start`.

## Versioning

v1 is frozen. A change only adds optional fields, which keeps `v`; removing
a field or changing its meaning bumps `v` (the channel name and the registry
key carry it). A consumer ignores fields it does not know.
