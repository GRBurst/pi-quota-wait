// The process's side of quota-wait: one runtime per process (the coordinator
// with a clock and timers, the last readings seen, the process registry) and
// the settings, read once. Every session of the process, children and reloads
// included, shares them through globalThis.
import { readFileSync } from "node:fs";
import { ADAPTERS } from "../core/adapter.ts";
import type { ActiveWait, CancelReason, Mode, QuotaWaitEvent, QuotaWaitRegistryV1, Role } from "../core/events.ts";
import { evidenceEpisode, initial, isArmed, reduce, type CoordState, type Effect, type Episode, type Input } from "../core/coordinator.ts";
import { parseSettings, type Parsed, type ProviderId, type Settings } from "../core/settings.ts";
import { episodeKey, type Exhausted, type Reading } from "../core/windows.ts";
import { probeUsage } from "./probe.ts";

export type Clock = {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  random(): number;
};

export type ProcessDeps = {
  clock: Clock;
  agentDir: string;
  fetch: typeof fetch;
  /** The file's text; undefined iff it does not exist. */
  readFile(path: string): string | undefined;
};

/** The real process: wall clock, timers, Math.random, fetch, the file system. */
export function processDeps(agentDir: string): ProcessDeps {
  return {
    clock: {
      now: () => Date.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      random: () => Math.random(),
    },
    agentDir,
    fetch: (input, init) => fetch(input, init),
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch (err) {
        if ((err as { code?: unknown }).code === "ENOENT") return undefined;
        throw err;
      }
    },
  };
}

export type JoinRequest = {
  waitId: string;
  sessionId: string;
  provider: string;
  model: string;
  mode: Mode;
  exhausted: Exhausted;
  head?: boolean;
};

type Outcome = { role: Role; rearms: number; resetAt: number; wakeAt: number };
export type Wake = { role: Role; resetAt: number; wakeAt: number };
export type Release = ({ outcome: "resumed" } | { outcome: "cancelled"; reason: CancelReason }) & Outcome;

export interface Runtime {
  readonly registry: QuotaWaitRegistryV1;
  observe(provider: string, readings: readonly Reading[]): void;
  lastKnown(provider: string): readonly Reading[];
  success(provider: string, model: string): void;
  episodeFor(provider: string, model: string): Exhausted | undefined;
  armed(provider: string): boolean;
  episodes(): readonly Episode[];
  /** `onWake` hears the reset, the wake time and the role at the join, and again at each re-arm; what it throws is dropped. */
  join(r: JoinRequest, onWake: (w: Wake) => void): Promise<Release>;
  /** Resolves that join as cancelled; waits() drops it at once. */
  cancel(waitId: string, reason: CancelReason): void;
  cancelAll(reason: "command"): number;
  /** The usage endpoint, single-flight per provider: a probe started at or after `after` is shared. */
  probe(provider: ProviderId, after: number, token: () => Promise<string | undefined>): Promise<readonly Reading[] | "failed">;
  /** To every registry subscriber, synchronously, each isolated from the others. */
  publish(e: QuotaWaitEvent): void;
}

// Timers sleep at most this long, then look at the clock again: a machine that
// was suspended across a wake time releases within a minute of waking up.
export const MAX_SLEEP_MS = 60_000;

type Waiter = Outcome & {
  request: JoinRequest;
  since: number;
  resolve(r: Release): void;
  onWake(w: Wake): void;
};

const iso = (ms: number): string => new Date(ms).toISOString();
export const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// A session's onWake failure is its own: the other effects of the same input,
// the next timer and the join itself go on.
function tell(w: Waiter, wake: Wake): void {
  try {
    w.onWake(wake);
  } catch (err) {
    // A session reports its own display and record failures (session.ts), so
    // only a fault of that report itself lands here. The runtime belongs to
    // no session and has no UI to speak through: the console, as the
    // single-copy guard does, though it may write over a TUI.
    console.warn(`quota-wait: a wait's display or record failed: ${describe(err)}`);
  }
}

const activeWait = (w: Waiter): ActiveWait =>
  Object.freeze({
    waitId: w.request.waitId,
    sessionId: w.request.sessionId,
    provider: w.request.provider,
    model: w.request.model,
    window: w.request.exhausted.window,
    ...(w.request.exhausted.scope === undefined ? {} : { scope: w.request.exhausted.scope }),
    resetAt: iso(w.resetAt),
    wakeAt: iso(w.wakeAt),
    since: iso(w.since),
    role: w.role,
    mode: w.request.mode,
  });

export function createRuntime(deps: ProcessDeps, settings: Settings): Runtime {
  const { clock } = deps;
  const cfg = { marginMs: settings.marginMs, staggerMs: settings.staggerMs, leadTimeoutMs: settings.leadTimeoutMs };
  let state: CoordState = initial;
  let timer: unknown;
  const waiters = new Map<string, Waiter>();
  const readings = new Map<string, Map<string, Reading>>();
  const subscribers = new Set<(e: QuotaWaitEvent) => void>();
  const probes = new Map<string, { startedAt: number; result: Promise<readonly Reading[] | "failed"> }>();

  const schedule = (at: number | undefined): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    if (at === undefined) return;
    const ms = Math.max(0, Math.min(at - clock.now(), MAX_SLEEP_MS));
    timer = clock.setTimeout(() => {
      timer = undefined;
      dispatch({ t: "tick", at: clock.now() });
    }, ms);
  };

  const effect = (f: Effect): void => {
    if (f.e === "timer") return;
    const w = waiters.get(f.waitId);
    if (w === undefined) return;
    if (f.e === "rearmed") {
      Object.assign(w, { rearms: w.rearms + 1, resetAt: f.resetAt, wakeAt: f.wakeAt });
      tell(w, { role: w.role, resetAt: f.resetAt, wakeAt: f.wakeAt });
      return;
    }
    waiters.delete(f.waitId);
    w.resolve({ outcome: "resumed", role: f.role, rearms: f.rearms, resetAt: f.resetAt, wakeAt: f.wakeAt });
  };

  function dispatch(i: Input): void {
    const { s, fx } = reduce(state, i, cfg);
    state = s;
    fx.forEach(effect);
    schedule(fx.find((f) => f.e === "timer")?.at);
  }

  const episodeOf = (waitId: string): Episode | undefined =>
    Object.values(state.episodes).find((ep) => ep.queue.some((w) => w.waitId === waitId));

  const registry: QuotaWaitRegistryV1 = Object.freeze({
    version: 1 as const,
    waits: () => Object.freeze([...waiters.values()].map(activeWait)),
    subscribe(fn: (e: QuotaWaitEvent) => void): () => void {
      const entry = (e: QuotaWaitEvent): void => fn(e);
      subscribers.add(entry);
      return () => void subscribers.delete(entry);
    },
  });

  const cancel = (waitId: string, reason: CancelReason): void => {
    const w = waiters.get(waitId);
    if (w === undefined) return;
    waiters.delete(waitId);
    dispatch({ t: "leave", at: clock.now(), waitId });
    w.resolve({ outcome: "cancelled", reason, role: w.role, rearms: w.rearms, resetAt: w.resetAt, wakeAt: w.wakeAt });
  };

  return {
    registry,
    observe(provider, rs) {
      const known = readings.get(provider) ?? new Map<string, Reading>();
      for (const r of rs) {
        const prev = known.get(episodeKey(r));
        if (prev === undefined || r.observedAt >= prev.observedAt) known.set(episodeKey(r), r);
      }
      readings.set(provider, known);
    },
    lastKnown: (provider) => [...(readings.get(provider)?.values() ?? [])],
    success: (provider, model) => dispatch({ t: "success", at: clock.now(), provider, model }),
    episodeFor: (provider, model) => evidenceEpisode(state, provider, model, clock.now()),
    armed: (provider) => isArmed(state, provider),
    episodes: () => Object.values(state.episodes),
    join(request, onWake) {
      const [low, high] = settings.jitterMs;
      const jitter = low + Math.round(clock.random() * (high - low));
      return new Promise<Release>((resolve) => {
        const since = clock.now();
        const w: Waiter = { request, since, resolve, onWake, role: "follower", rearms: 0, resetAt: request.exhausted.resetAt, wakeAt: since };
        waiters.set(request.waitId, w);
        const { waitId, sessionId, exhausted } = request;
        dispatch({ t: "join", at: since, waitId, sessionId, exhausted, jitter, ...(request.head ? { head: true } : {}) });
        const ep = episodeOf(waitId);
        if (ep !== undefined) {
          const lead = ep.phase === "armed" && ep.queue[0]?.waitId === waitId;
          Object.assign(w, { role: lead ? "lead" : "follower", resetAt: ep.exhausted.resetAt, wakeAt: ep.wakeAt });
        }
        tell(w, { role: w.role, resetAt: w.resetAt, wakeAt: w.wakeAt });
      });
    },
    cancel,
    cancelAll(reason) {
      const ids = [...waiters.keys()];
      ids.forEach((id) => cancel(id, reason));
      return ids.length;
    },
    probe(provider, after, token) {
      const inFlight = probes.get(provider);
      if (inFlight !== undefined && inFlight.startedAt >= after) return inFlight.result;
      const startedAt = clock.now();
      const ask = async (): Promise<readonly Reading[] | "failed"> => {
        const t = await token();
        return t ? probeUsage(ADAPTERS[provider], t, deps.fetch, clock.now(), { clock }) : "failed";
      };
      const result = ask().catch((): "failed" => "failed");
      const entry = { startedAt, result };
      probes.set(provider, entry);
      void result.then(() => probes.get(provider) === entry && probes.delete(provider));
      return result;
    },
    publish(e) {
      for (const fn of [...subscribers]) {
        try {
          fn(e);
        } catch {
          // A subscriber's failure is its own; the others still hear the event.
        }
      }
    },
  };
}

type Internal = { settings?: Parsed; runtime?: Runtime };
const shared = globalThis as { __quotaWait_internal_v1?: Internal; __quotaWait_v1?: QuotaWaitRegistryV1 };
const internal = (): Internal => (shared.__quotaWait_internal_v1 ??= {});

// The process's runtime, and the registry published with it. Called only by a
// session with quota-wait enabled: while it is off, the registry never appears.
export function runtime(deps: ProcessDeps, settings: Settings): Runtime {
  const own = internal();
  own.runtime ??= createRuntime(deps, settings);
  shared.__quotaWait_v1 ??= own.runtime.registry;
  return own.runtime;
}

// `<agentDir>/quota-wait/settings.json`, read once per process: a change applies
// after a restart of pi, not after a reload. A file that cannot be read or
// parsed, or that the parser refuses, leaves quota-wait off with one warning.
export function settingsOnce(deps: ProcessDeps, warn: (msg: string) => void): Parsed {
  const own = internal();
  if (own.settings !== undefined) return own.settings;
  let parsed: Parsed;
  try {
    const text = deps.readFile(`${deps.agentDir}/quota-wait/settings.json`);
    parsed = parseSettings(text === undefined ? undefined : JSON.parse(text));
  } catch (err) {
    parsed = { ok: false, reason: describe(err) };
  }
  own.settings = parsed;
  if (!parsed.ok) warn(`quota-wait: settings ignored: ${parsed.reason}`);
  return parsed;
}
