// Many sessions waiting for one reset: who is released when. A pure reducer,
// `reduce(state, input, cfg) => { state, effects }`; the clock, the timers and
// the random jitter belong to the shell, which feeds `at` and `jitter` in.
//
// An episode is one exhausted window (provider|window|scope) and the sessions
// queued on it. It is `armed` until its wake time, then its first waiter is
// released as the lead (`lead-out`).
import type { Role } from "./events.ts";
import type { Settings } from "./settings.ts";
import { appliesTo, episodeKey, type Exhausted } from "./windows.ts";

export type Waiter = { waitId: string; sessionId: string; joinedAt: number; rearms: number };

type Base = { key: string; exhausted: Exhausted; jitter: number; wakeAt: number; queue: readonly Waiter[] };
export type Episode = (Base & { phase: "armed" }) | (Base & { phase: "lead-out"; leadAt: number });

export type CoordState = { episodes: Readonly<Record<string, Episode>> };
export const initial: CoordState = { episodes: {} };

export type Cfg = Pick<Settings, "marginMs" | "staggerMs" | "leadTimeoutMs">;

export type Input =
  | { t: "join"; at: number; waitId: string; sessionId: string; exhausted: Exhausted; jitter: number }
  | { t: "tick"; at: number };

export type Effect =
  | { e: "release"; waitId: string; role: Role; rearms: number; resetAt: number; wakeAt: number }
  | { e: "timer"; at: number };

type Episodes = Readonly<Record<string, Episode>>;
type Step = { episodes: Episodes; fx: readonly Effect[] };

const release = (w: Waiter, role: Role, ep: Episode): Effect => ({
  e: "release",
  waitId: w.waitId,
  role,
  rearms: w.rearms,
  resetAt: ep.exhausted.resetAt,
  wakeAt: ep.wakeAt,
});

function join(episodes: Episodes, i: Extract<Input, { t: "join" }>, cfg: Cfg): Step {
  const key = episodeKey(i.exhausted);
  const waiter: Waiter = { waitId: i.waitId, sessionId: i.sessionId, joinedAt: i.at, rearms: 0 };
  const known = episodes[key];
  const episode: Episode = known
    ? { ...known, queue: [...known.queue, waiter] }
    : { phase: "armed", key, exhausted: i.exhausted, jitter: i.jitter, wakeAt: i.exhausted.resetAt + cfg.marginMs + i.jitter, queue: [waiter] };
  return { episodes: { ...episodes, [key]: episode }, fx: [] };
}

function tickEpisode(ep: Episode, at: number): { episode: Episode; fx: readonly Effect[] } {
  switch (ep.phase) {
    case "armed": {
      const [head, ...rest] = ep.queue;
      if (head === undefined || at < ep.wakeAt) return { episode: ep, fx: [] };
      return { episode: { ...ep, phase: "lead-out", leadAt: at, queue: rest }, fx: [release(head, "lead", ep)] };
    }
    case "lead-out":
      return { episode: ep, fx: [] };
  }
}

function tick(episodes: Episodes, at: number): Step {
  return Object.values(episodes).reduce<Step>(
    (acc, ep) => {
      const ticked = tickEpisode(ep, at);
      return { episodes: { ...acc.episodes, [ep.key]: ticked.episode }, fx: [...acc.fx, ...ticked.fx] };
    },
    { episodes: {}, fx: [] },
  );
}

// Every episode left has a next moment something happens to it.
const nextDue = (ep: Episode, cfg: Cfg): number => {
  switch (ep.phase) {
    case "armed":
      return ep.wakeAt;
    case "lead-out":
      return ep.leadAt + cfg.leadTimeoutMs;
  }
};

// One `timer` effect, for the earliest due time, whenever an episode is left.
export function reduce(s: CoordState, i: Input, cfg: Cfg): { s: CoordState; fx: readonly Effect[] } {
  const step = i.t === "join" ? join(s.episodes, i, cfg) : tick(s.episodes, i.at);
  const { episodes } = step;
  const due = Object.values(episodes).map((ep) => nextDue(ep, cfg));
  const fx = due.length === 0 ? step.fx : [...step.fx, { e: "timer" as const, at: Math.min(...due) }];
  return { s: { episodes }, fx };
}

// The exhausted window of an episode that binds this model and resets in the
// future: the latest such reset.
export function armedEpisode(s: CoordState, provider: string, model: string, now: number): Exhausted | undefined {
  return Object.values(s.episodes)
    .filter((ep) => ep.exhausted.provider === provider && appliesTo(ep.exhausted.scope, model) && ep.exhausted.resetAt > now)
    .map((ep) => ep.exhausted)
    .reduce<Exhausted | undefined>((latest, x) => (latest === undefined || x.resetAt > latest.resetAt ? x : latest), undefined);
}

export function isArmed(s: CoordState, provider: string): boolean {
  return Object.values(s.episodes).some((ep) => ep.exhausted.provider === provider);
}
