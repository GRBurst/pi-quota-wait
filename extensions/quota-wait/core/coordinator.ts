// Many sessions waiting for one reset: who is released when. A pure reducer,
// `reduce(state, input, cfg) => { state, effects }`; the clock, the timers and
// the random jitter belong to the shell, which feeds `at` and `jitter` in.
//
// An episode is one exhausted window (provider|window|scope) and the sessions
// queued on it, in order:
//   armed     until the wake time (reset + margin + jitter); then the first
//             waiter is released as the one lead
//   lead-out  the lead is on its way; the episode opens at the first success
//             of the provider after that release, or `leadTimeoutMs` after it
//   open      the others are released one `staggerMs` after the other
// An episode with nobody left to release is dropped, except one whose lead is
// out (it still counts as armed until it opens or times out).
import type { Role } from "./events.ts";
import type { Settings } from "./settings.ts";
import { appliesTo, episodeKey, type Exhausted } from "./windows.ts";

export type Waiter = { waitId: string; sessionId: string; joinedAt: number; rearms: number };

type Base = { key: string; exhausted: Exhausted; jitter: number; wakeAt: number; queue: readonly Waiter[] };
export type Episode =
  | (Base & { phase: "armed" })
  | (Base & { phase: "lead-out"; leadAt: number })
  | (Base & { phase: "open"; openAt: number; releasedSinceOpen: number });

type Open = Extract<Episode, { phase: "open" }>;

export type CoordState = { episodes: Readonly<Record<string, Episode>> };
export const initial: CoordState = { episodes: {} };

export type Cfg = Pick<Settings, "marginMs" | "staggerMs" | "leadTimeoutMs">;

export type Input =
  | { t: "join"; at: number; waitId: string; sessionId: string; exhausted: Exhausted; jitter: number; head?: boolean }
  | { t: "tick"; at: number }
  | { t: "success"; at: number; provider: string; model: string }
  | { t: "leave"; at: number; waitId: string };

export type Effect =
  | { e: "release"; waitId: string; role: Role; rearms: number; resetAt: number; wakeAt: number }
  | { e: "rearmed"; waitId: string; resetAt: number; wakeAt: number }
  | { e: "timer"; at: number };

type Episodes = Readonly<Record<string, Episode>>;
type Step = { episodes: Episodes; fx: readonly Effect[] };
type Ticked = { episode: Episode; fx: readonly Effect[] };

const release = (w: Waiter, role: Role, ep: Episode): Effect => ({
  e: "release",
  waitId: w.waitId,
  role,
  rearms: w.rearms,
  resetAt: ep.exhausted.resetAt,
  wakeAt: ep.wakeAt,
});

// A later reset re-arms only past this: the fallback reset (retry-after) is
// counted from each response, so two failures of one hit differ by some ms.
export const REARM_TOLERANCE_MS = 1000;

const wakeAtOf = (resetAt: number, jitter: number, cfg: Cfg): number => resetAt + cfg.marginMs + jitter;

// A later reset moves the whole episode: back to armed, new wake time (from
// the joiner's jitter), every waiter counts one more re-arm.
function rearm(ep: Episode, i: Extract<Input, { t: "join" }>, cfg: Cfg): Ticked {
  const wakeAt = wakeAtOf(i.exhausted.resetAt, i.jitter, cfg);
  const queue = ep.queue.map((w) => ({ ...w, rearms: w.rearms + 1 }));
  return {
    episode: { phase: "armed", key: ep.key, exhausted: i.exhausted, jitter: i.jitter, wakeAt, queue },
    fx: queue.map((w) => ({ e: "rearmed", waitId: w.waitId, resetAt: i.exhausted.resetAt, wakeAt })),
  };
}

function join(episodes: Episodes, i: Extract<Input, { t: "join" }>, cfg: Cfg): Step {
  const key = episodeKey(i.exhausted);
  const waiter: Waiter = { waitId: i.waitId, sessionId: i.sessionId, joinedAt: i.at, rearms: 0 };
  const known = episodes[key];
  if (known === undefined) {
    const wakeAt = wakeAtOf(i.exhausted.resetAt, i.jitter, cfg);
    const episode: Episode = { phase: "armed", key, exhausted: i.exhausted, jitter: i.jitter, wakeAt, queue: [waiter] };
    return { episodes: { ...episodes, [key]: episode }, fx: [] };
  }
  const later = i.exhausted.resetAt - known.exhausted.resetAt > REARM_TOLERANCE_MS;
  const { episode, fx } = later ? rearm(known, i, cfg) : { episode: known, fx: [] };
  const queue = i.head ? [waiter, ...episode.queue] : [...episode.queue, waiter];
  return { episodes: { ...episodes, [key]: { ...episode, queue } }, fx };
}

const opened = (ep: Base, openAt: number): Open => ({
  phase: "open",
  key: ep.key,
  exhausted: ep.exhausted,
  jitter: ep.jitter,
  wakeAt: ep.wakeAt,
  queue: ep.queue,
  openAt,
  releasedSinceOpen: 0,
});

// Followers go one `staggerMs` after the other, the first at the opening.
function releaseDue(ep: Open, at: number, cfg: Cfg, fx: readonly Effect[] = []): Ticked {
  const [head, ...rest] = ep.queue;
  if (head === undefined || ep.openAt + ep.releasedSinceOpen * cfg.staggerMs > at) return { episode: ep, fx };
  const next = { ...ep, queue: rest, releasedSinceOpen: ep.releasedSinceOpen + 1 };
  return releaseDue(next, at, cfg, [...fx, release(head, "follower", ep)]);
}

function tickEpisode(ep: Episode, at: number, cfg: Cfg): Ticked {
  switch (ep.phase) {
    case "armed": {
      const [head, ...rest] = ep.queue;
      if (head === undefined || at < ep.wakeAt) return { episode: ep, fx: [] };
      return { episode: { ...ep, phase: "lead-out", leadAt: at, queue: rest }, fx: [release(head, "lead", ep)] };
    }
    case "lead-out": {
      const openAt = ep.leadAt + cfg.leadTimeoutMs;
      return at < openAt ? { episode: ep, fx: [] } : releaseDue(opened(ep, openAt), at, cfg);
    }
    case "open":
      return releaseDue(ep, at, cfg);
  }
}

function tick(episodes: Episodes, at: number, cfg: Cfg): Step {
  return Object.values(episodes).reduce<Step>(
    (acc, ep) => {
      const ticked = tickEpisode(ep, at, cfg);
      return { episodes: { ...acc.episodes, [ep.key]: ticked.episode }, fx: [...acc.fx, ...ticked.fx] };
    },
    { episodes: {}, fx: [] },
  );
}

// A success of the provider opens the episodes whose lead is out (for a scoped
// window, only a success of a model of that family), then time passes as usual.
function success(episodes: Episodes, i: Extract<Input, { t: "success" }>, cfg: Cfg): Step {
  const opens = (ep: Episode): boolean =>
    ep.phase === "lead-out" && ep.exhausted.provider === i.provider && appliesTo(ep.exhausted.scope, i.model) && i.at >= ep.leadAt;
  const after = Object.fromEntries(Object.entries(episodes).map(([key, ep]) => [key, opens(ep) ? opened(ep, i.at) : ep]));
  return tick(after, i.at, cfg);
}

function leave(episodes: Episodes, waitId: string): Step {
  const without = (ep: Episode): Episode => ({ ...ep, queue: ep.queue.filter((w) => w.waitId !== waitId) });
  return { episodes: Object.fromEntries(Object.entries(episodes).map(([key, ep]) => [key, without(ep)])), fx: [] };
}

const withoutIdle = (episodes: Episodes): Episodes =>
  Object.fromEntries(Object.entries(episodes).filter(([, ep]) => ep.phase === "lead-out" || ep.queue.length > 0));

// Every episode left has a next moment something happens to it.
const nextDue = (ep: Episode, cfg: Cfg): number => {
  switch (ep.phase) {
    case "armed":
      return ep.wakeAt;
    case "lead-out":
      return ep.leadAt + cfg.leadTimeoutMs;
    case "open":
      return ep.openAt + ep.releasedSinceOpen * cfg.staggerMs;
  }
};

function apply(episodes: Episodes, i: Input, cfg: Cfg): Step {
  switch (i.t) {
    case "join":
      return join(episodes, i, cfg);
    case "tick":
      return tick(episodes, i.at, cfg);
    case "success":
      return success(episodes, i, cfg);
    case "leave":
      return leave(episodes, i.waitId);
  }
}

// One `timer` effect, for the earliest due time, whenever an episode is left.
export function reduce(s: CoordState, i: Input, cfg: Cfg): { s: CoordState; fx: readonly Effect[] } {
  const step = apply(s.episodes, i, cfg);
  const episodes = withoutIdle(step.episodes);
  const due = Object.values(episodes).map((ep) => nextDue(ep, cfg));
  const fx = due.length === 0 ? step.fx : [...step.fx, { e: "timer" as const, at: Math.min(...due) }];
  return { s: { episodes }, fx };
}

// Armed: waiting for its wake time or for its lead to come back.
const isArmedEpisode = (ep: Episode): boolean => ep.phase === "armed" || ep.phase === "lead-out";

// Evidence for a wait: the exhausted window of an episode still in `armed`
// (not `lead-out`: a released lead is no evidence) that binds this model and
// resets in the future; the latest such reset.
export function evidenceEpisode(s: CoordState, provider: string, model: string, now: number): Exhausted | undefined {
  return Object.values(s.episodes)
    .filter((ep) => ep.phase === "armed" && ep.exhausted.provider === provider && appliesTo(ep.exhausted.scope, model) && ep.exhausted.resetAt > now)
    .map((ep) => ep.exhausted)
    .reduce<Exhausted | undefined>((latest, x) => (latest === undefined || x.resetAt > latest.resetAt ? x : latest), undefined);
}

export function isArmed(s: CoordState, provider: string): boolean {
  return Object.values(s.episodes).some((ep) => isArmedEpisode(ep) && ep.exhausted.provider === provider);
}
