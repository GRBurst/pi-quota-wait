// The events contract, v1: what quota-wait tells the rest of the process (the
// session bus, the process registry). Self-contained on purpose: no import, so
// consumers may copy the types and pi-economics compares its copies with these.
// Adding an optional field keeps `v`; removing a field or changing its meaning
// bumps it.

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

type Who = { sessionId: string; provider: string; model: string };

// Optional keys are omitted, never `undefined`: the JSON lines stay minimal.
const iso = (ms: number): string => new Date(ms).toISOString();
const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } =>
  value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });

export function startEvent(
  w: Who & {
    waitId: string;
    window: WindowId;
    scope?: string;
    resetAt: number;
    wakeAt: number;
    source: Source;
    role: Role;
    mode: Mode;
  },
  now: number,
): Extract<QuotaWaitEvent, { type: "start" }> {
  return {
    v: 1,
    ts: iso(now),
    type: "start",
    sessionId: w.sessionId,
    provider: w.provider,
    model: w.model,
    waitId: w.waitId,
    window: w.window,
    ...optional("scope", w.scope),
    resetAt: iso(w.resetAt),
    wakeAt: iso(w.wakeAt),
    source: w.source,
    role: w.role,
    mode: w.mode,
  };
}

// A deferred end (an abort, settled later) passes the abort's time as `now`.
export function endEvent(
  w: Who & {
    waitId: string;
    window: WindowId;
    scope?: string;
    resetAt: number;
    waitedMs: number;
    rearms: number;
    role: Role;
    mode: Mode;
  } & ({ outcome: "resumed" } | { outcome: "cancelled"; reason: CancelReason }),
  now: number,
): Extract<QuotaWaitEvent, { type: "end" }> {
  return {
    v: 1,
    ts: iso(now),
    type: "end",
    sessionId: w.sessionId,
    provider: w.provider,
    model: w.model,
    waitId: w.waitId,
    window: w.window,
    ...optional("scope", w.scope),
    resetAt: iso(w.resetAt),
    waitedMs: w.waitedMs,
    rearms: w.rearms,
    role: w.role,
    mode: w.mode,
    outcome: w.outcome,
    ...(w.outcome === "cancelled" ? { reason: w.reason } : {}),
  };
}

export function skipEvent(
  w: Who & { reason: SkipReason; window?: WindowId; scope?: string; resetAt?: number },
  now: number,
): Extract<QuotaWaitEvent, { type: "skip" }> {
  return {
    v: 1,
    ts: iso(now),
    type: "skip",
    sessionId: w.sessionId,
    provider: w.provider,
    model: w.model,
    ...optional("window", w.window),
    ...optional("scope", w.scope),
    ...optional("resetAt", w.resetAt === undefined ? undefined : iso(w.resetAt)),
    reason: w.reason,
  };
}
