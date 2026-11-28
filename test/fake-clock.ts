// A clock and timers under the test's control, with seeded randomness.
// `advance` moves time forward and fires every timer that falls due, in order,
// letting promise chains settle after each; `jump` moves time without firing
// anything (a machine waking from suspend).
import type { Clock } from "../extensions/quota-wait/shell/process.ts";
import { mulberry32 } from "./prng.ts";

type Timer = { id: number; at: number; fn: () => void };

export type FakeClock = Clock & {
  advance(ms: number): Promise<void>;
  jump(ms: number): void;
  /** The due time of the earliest pending timer. */
  nextAt(): number | undefined;
};

export const START = Date.parse("2026-11-26T20:00:00Z");

// A macrotask turn: every promise chain queued before it has run.
export const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function fakeClock(seed = 1, start = START): FakeClock {
  let now = start;
  let next = 1;
  let timers: Timer[] = [];
  const random = mulberry32(seed);
  const earliest = (until: number): Timer | undefined =>
    timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
  return {
    now: () => now,
    random,
    setTimeout(fn: () => void, ms: number): unknown {
      const t = { id: next++, at: now + Math.max(0, ms), fn };
      timers.push(t);
      return t.id;
    },
    clearTimeout(handle: unknown): void {
      timers = timers.filter((t) => t.id !== handle);
    },
    jump(ms: number): void {
      now += ms;
    },
    nextAt: () => (timers.length === 0 ? undefined : Math.min(...timers.map((t) => t.at))),
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      await settle();
      for (let t = earliest(target); t !== undefined; t = earliest(target)) {
        const due = t;
        timers = timers.filter((x) => x !== due);
        now = Math.max(now, due.at);
        due.fn();
        await settle();
      }
      now = Math.max(now, target);
      await settle();
    },
  };
}
