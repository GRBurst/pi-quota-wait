import { test } from "node:test";
import assert from "node:assert/strict";
import {
  armedEpisode,
  initial,
  isArmed,
  reduce,
  type CoordState,
  type Effect,
  type Input,
} from "../extensions/quota-wait/core/coordinator.ts";
import type { Exhausted } from "../extensions/quota-wait/core/windows.ts";

const CFG = { marginMs: 5000, staggerMs: 1000, leadTimeoutMs: 90_000 };
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-4-6";
const KEY = "anthropic|5h|";

const exhausted = (resetAt: number, o: Partial<Exhausted> = {}): Exhausted => ({
  provider: "anthropic",
  window: "5h",
  resetAt,
  source: "failure-headers",
  ...o,
});
const join = (at: number, n: number, resetAt: number, jitter: number, o: Partial<Exhausted> = {}): Input => ({
  t: "join",
  at,
  waitId: `w${n}`,
  sessionId: `s${n}`,
  exhausted: exhausted(resetAt, o),
  jitter,
});

type Run = { s: CoordState; fx: readonly Effect[] };
const step = (s: CoordState, i: Input): Run => reduce(s, i, CFG);
const queueOf = (s: CoordState, key = KEY): string[] => (s.episodes[key]?.queue ?? []).map((w) => w.waitId);
const timers = (fx: readonly Effect[]): number[] => fx.flatMap((e) => (e.e === "timer" ? [e.at] : []));
const releases = (fx: readonly Effect[]) => fx.flatMap((e) => (e.e === "release" ? [e] : []));

test("first join arms", () => {
  const { s, fx } = step(initial, join(0, 1, 100_000, 7));
  const ep = s.episodes[KEY];
  assert.equal(ep?.phase, "armed");
  assert.equal(ep?.wakeAt, 105_007);
  assert.deepEqual(queueOf(s), ["w1"]);
  assert.deepEqual(fx, [{ e: "timer", at: 105_007 }]);
});

test("second join queues in order and keeps the wake time", () => {
  const first = step(initial, join(0, 1, 100_000, 7));
  const { s, fx } = step(first.s, join(10, 2, 100_000, 20_000));
  assert.deepEqual(queueOf(s), ["w1", "w2"]);
  assert.equal(s.episodes[KEY]?.wakeAt, 105_007);
  assert.deepEqual(fx, [{ e: "timer", at: 105_007 }]);
});

test("a waiter records who and when it joined", () => {
  const { s } = step(initial, join(42, 1, 100_000, 7));
  assert.deepEqual(s.episodes[KEY]?.queue, [{ waitId: "w1", sessionId: "s1", joinedAt: 42, rearms: 0 }]);
});

test("tick before wake releases nothing", () => {
  const armed = step(initial, join(0, 1, 100_000, 7)).s;
  const { s, fx } = step(armed, { t: "tick", at: 105_006 });
  assert.deepEqual(fx, [{ e: "timer", at: 105_007 }]);
  assert.equal(s.episodes[KEY]?.phase, "armed");
});

test("tick at wake releases the head as lead", () => {
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  s = step(s, join(1, 2, 100_000, 8)).s;
  const run = step(s, { t: "tick", at: 105_007 });
  assert.deepEqual(run.fx, [
    { e: "release", waitId: "w1", role: "lead", rearms: 0, resetAt: 100_000, wakeAt: 105_007 },
    { e: "timer", at: 105_007 + CFG.leadTimeoutMs },
  ]);
  const ep = run.s.episodes[KEY];
  assert.equal(ep?.phase, "lead-out");
  assert.equal(ep?.phase === "lead-out" && ep.leadAt, 105_007);
  assert.deepEqual(queueOf(run.s), ["w2"]);
});

test("a late tick releases one lead, at the tick", () => {
  const armed = step(initial, join(0, 1, 100_000, 7)).s;
  const run = step(armed, { t: "tick", at: 500_000 });
  assert.equal(releases(run.fx).length, 1);
  const ep = run.s.episodes[KEY];
  assert.equal(ep?.phase === "lead-out" && ep.leadAt, 500_000);
  assert.deepEqual(timers(run.fx), [500_000 + CFG.leadTimeoutMs]);
});

test("distinct windows are distinct episodes; the timer is the earliest due time", () => {
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  const run = step(s, join(0, 2, 50_000, 3, { window: "7d", scope: "opus" }));
  s = run.s;
  assert.deepEqual(Object.keys(s.episodes).sort(), [KEY, "anthropic|7d|opus"].sort());
  assert.deepEqual(timers(run.fx), [55_003]);
});

test("armedEpisode: before the reset, applicable, latest reset", () => {
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  assert.deepEqual(armedEpisode(s, "anthropic", OPUS, 99_999), exhausted(100_000));
  assert.equal(armedEpisode(s, "anthropic", OPUS, 100_000), undefined);
  assert.equal(armedEpisode(s, "elsewhere", OPUS, 0), undefined);
  s = step(s, join(0, 2, 200_000, 7, { window: "7d", scope: "opus" })).s;
  assert.equal(armedEpisode(s, "anthropic", OPUS, 0)?.resetAt, 200_000);
  assert.equal(armedEpisode(s, "anthropic", SONNET, 0)?.resetAt, 100_000);
});

test("armedEpisode also sees an episode whose lead is out", () => {
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  s = step(s, { t: "tick", at: 105_007 }).s;
  assert.equal(s.episodes[KEY]?.phase, "lead-out");
  assert.equal(armedEpisode(s, "anthropic", OPUS, 50_000)?.resetAt, 100_000);
});

test("isArmed: armed and lead-out, per provider", () => {
  assert.equal(isArmed(initial, "anthropic"), false);
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  assert.equal(isArmed(s, "anthropic"), true);
  assert.equal(isArmed(s, "elsewhere"), false);
  s = step(s, { t: "tick", at: 105_007 }).s;
  assert.equal(isArmed(s, "anthropic"), true);
});
