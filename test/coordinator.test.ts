import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evidenceEpisode,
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
const join = (at: number, n: number, resetAt: number, jitter: number, o: Partial<Exhausted> = {}): Extract<Input, { t: "join" }> => ({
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

test("evidenceEpisode: before the reset, applicable, latest reset", () => {
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  assert.deepEqual(evidenceEpisode(s, "anthropic", OPUS, 99_999), exhausted(100_000));
  assert.equal(evidenceEpisode(s, "anthropic", OPUS, 100_000), undefined);
  assert.equal(evidenceEpisode(s, "elsewhere", OPUS, 0), undefined);
  s = step(s, join(0, 2, 200_000, 7, { window: "7d", scope: "opus" })).s;
  assert.equal(evidenceEpisode(s, "anthropic", OPUS, 0)?.resetAt, 200_000);
  assert.equal(evidenceEpisode(s, "anthropic", SONNET, 0)?.resetAt, 100_000);
});

test("a lead-out episode is no evidence, though it is still armed", () => {
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  s = step(s, { t: "tick", at: 105_007 }).s;
  assert.equal(s.episodes[KEY]?.phase, "lead-out");
  // The phase filter is what excludes it: the reset is already past at this clock.
  assert.equal(evidenceEpisode(s, "anthropic", OPUS, 105_007), undefined);
  assert.equal(isArmed(s, "anthropic"), true);
});

test("isArmed: armed and lead-out, per provider", () => {
  assert.equal(isArmed(initial, "anthropic"), false);
  let s = step(initial, join(0, 1, 100_000, 7)).s;
  assert.equal(isArmed(s, "anthropic"), true);
  assert.equal(isArmed(s, "elsewhere"), false);
  s = step(s, { t: "tick", at: 105_007 }).s;
  assert.equal(isArmed(s, "anthropic"), true);
});

// --- open, stagger, timeout, cancel, re-arm ---------------------------------

const WAKE = 105_007; // join at reset 100_000 with jitter 7
const tickAt = (at: number): Input => ({ t: "tick", at });
const successAt = (at: number, model = OPUS, provider = "anthropic"): Input => ({ t: "success", at, provider, model });
const leave = (at: number, waitId: string): Input => ({ t: "leave", at, waitId });

// Feeds the inputs one after the other; returns the last state and all effects.
const play = (...inputs: Input[]): Run =>
  inputs.reduce<Run>(
    (acc, i) => {
      const next = step(acc.s, i);
      return { s: next.s, fx: [...acc.fx, ...next.fx] };
    },
    { s: initial, fx: [] },
  );
const lastStep = (s: CoordState, i: Input): Run => step(s, i);
const three = [join(0, 1, 100_000, 7), join(1, 2, 100_000, 8), join(2, 3, 100_000, 9)];
const released = (fx: readonly Effect[]) => releases(fx).map((r) => [r.waitId, r.role]);

test("a reset at most a second later is the same reset: no re-arm", () => {
  const first = step(initial, join(0, 1, 100_000, 7)).s;
  const exact = step(first, join(700, 2, 101_000, 9));
  assert.deepEqual(exact.fx.filter((e) => e.e === "rearmed"), [], "exactly one second later is still the same");
  const same = step(first, join(700, 2, 100_700, 9));
  assert.deepEqual(same.fx.filter((e) => e.e === "rearmed"), []);
  assert.equal(same.s.episodes[KEY]?.wakeAt, 105_007);
  const later = step(first, join(700, 2, 101_001, 9));
  assert.equal(later.fx.filter((e) => e.e === "rearmed").length, 1);
});

test("success opens and staggers", () => {
  const afterLead = play(...three, tickAt(WAKE));
  assert.deepEqual(released(afterLead.fx), [["w1", "lead"]]);

  const opened = lastStep(afterLead.s, successAt(WAKE + 10));
  assert.deepEqual(released(opened.fx), [["w2", "follower"]]);
  assert.deepEqual(timers(opened.fx), [WAKE + 10 + CFG.staggerMs]);
  const open = opened.s.episodes[KEY];
  assert.equal(open?.phase === "open" && open.openAt, WAKE + 10);

  assert.deepEqual(lastStep(opened.s, tickAt(WAKE + 10 + CFG.staggerMs - 1)).fx.length, 1, "only the timer");
  const last = lastStep(opened.s, tickAt(WAKE + 10 + CFG.staggerMs));
  assert.deepEqual(released(last.fx), [["w3", "follower"]]);
  assert.deepEqual(last.s.episodes, {}, "the episode is gone after its last waiter");
  assert.deepEqual(timers(last.fx), []);
});

test("a late tick releases every follower whose time has come", () => {
  const opened = play(...three, tickAt(WAKE), successAt(WAKE + 10));
  const late = lastStep(opened.s, tickAt(WAKE + 10 + 5 * CFG.staggerMs));
  assert.deepEqual(released(late.fx), [["w3", "follower"]]);
});

test("success of another scope or provider does not open", () => {
  const scoped = { window: "7d", scope: "opus" } as const;
  const lead = play(join(0, 1, 100_000, 7, scoped), join(1, 2, 100_000, 8, scoped), join(2, 3, 100_000, 9, scoped), tickAt(WAKE));
  const key = "anthropic|7d|opus";
  for (const other of [successAt(WAKE + 5, SONNET), successAt(WAKE + 5, OPUS, "elsewhere")]) {
    const run = lastStep(lead.s, other);
    assert.deepEqual(releases(run.fx), []);
    assert.equal(run.s.episodes[key]?.phase, "lead-out");
  }
  assert.equal(lastStep(lead.s, successAt(WAKE + 5, OPUS)).s.episodes[key]?.phase, "open");
});

test("success before the lead's release does not open", () => {
  const armed = play(...three);
  const early = lastStep(armed.s, successAt(WAKE - 1));
  assert.equal(early.s.episodes[KEY]?.phase, "armed");
  assert.deepEqual(releases(early.fx), []);

  const lateLead = play(...three, tickAt(WAKE + 500));
  const stray = lastStep(lateLead.s, successAt(WAKE + 499));
  assert.equal(stray.s.episodes[KEY]?.phase, "lead-out");
  assert.deepEqual(releases(stray.fx), []);
});

test("success also ticks the episodes that came due", () => {
  const armed = play(...three);
  const run = lastStep(armed.s, successAt(WAKE + 1, OPUS, "elsewhere"));
  assert.deepEqual(released(run.fx), [["w1", "lead"]]);
});

test("lead timeout opens", () => {
  const afterLead = play(...three, tickAt(WAKE));
  const opened = lastStep(afterLead.s, tickAt(WAKE + CFG.leadTimeoutMs));
  assert.deepEqual(released(opened.fx), [["w2", "follower"]]);
  assert.deepEqual(timers(opened.fx), [WAKE + CFG.leadTimeoutMs + CFG.staggerMs]);
  const last = lastStep(opened.s, tickAt(WAKE + CFG.leadTimeoutMs + CFG.staggerMs));
  assert.deepEqual(released(last.fx), [["w3", "follower"]]);
  assert.deepEqual(last.s.episodes, {});
  const open = opened.s.episodes[KEY];
  assert.equal(open?.phase === "open" && open.openAt, WAKE + CFG.leadTimeoutMs, "opens at the timeout, not at the tick");
});

test("lead timeout: a tick before it changes nothing", () => {
  const afterLead = play(...three, tickAt(WAKE));
  const early = lastStep(afterLead.s, tickAt(WAKE + CFG.leadTimeoutMs - 1));
  assert.deepEqual(releases(early.fx), []);
  assert.equal(early.s.episodes[KEY]?.phase, "lead-out");
});

test("lone lead drains", () => {
  const armed = play(join(0, 1, 100_000, 7));
  const lead = lastStep(armed.s, tickAt(WAKE));
  assert.deepEqual(queueOf(lead.s), []);
  assert.deepEqual(timers(lead.fx), [WAKE + CFG.leadTimeoutMs]);
  const drained = lastStep(lead.s, tickAt(WAKE + CFG.leadTimeoutMs));
  assert.deepEqual(drained.s.episodes, {});
  assert.deepEqual(drained.fx, []);
});

test("lead cancel before wake: the next head leads", () => {
  const run = play(join(0, 1, 100_000, 7), join(1, 2, 100_000, 8), leave(5, "w1"));
  assert.deepEqual(queueOf(run.s), ["w2"]);
  const woken = lastStep(run.s, tickAt(WAKE));
  assert.deepEqual(released(woken.fx), [["w2", "lead"]]);
});

test("the last waiter leaving removes the episode and its timer", () => {
  const run = lastStep(play(join(0, 1, 100_000, 7)).s, leave(5, "w1"));
  assert.deepEqual(run.s.episodes, {});
  assert.deepEqual(run.fx, []);
});

test("leaving after the release changes nothing", () => {
  const lead = play(...three, tickAt(WAKE));
  const run = lastStep(lead.s, leave(WAKE + 1, "w1"));
  assert.deepEqual(run.s, lead.s);
  assert.deepEqual(releases(run.fx), []);
});

test("lead re-fail rearms followers", () => {
  const lead = play(...three, tickAt(WAKE));
  const refail = { ...join(WAKE + 5, 4, 200_000, 9), head: true };
  const run = lastStep(lead.s, refail);
  const wake = 200_000 + CFG.marginMs + 9;
  assert.deepEqual(
    run.fx.filter((e) => e.e === "rearmed"),
    [
      { e: "rearmed", waitId: "w2", resetAt: 200_000, wakeAt: wake },
      { e: "rearmed", waitId: "w3", resetAt: 200_000, wakeAt: wake },
    ],
  );
  assert.deepEqual(releases(run.fx), []);
  assert.deepEqual(timers(run.fx), [wake]);
  assert.deepEqual(queueOf(run.s), ["w4", "w2", "w3"]);
  assert.deepEqual(run.s.episodes[KEY]?.queue.map((w) => w.rearms), [0, 1, 1]);
  assert.equal(run.s.episodes[KEY]?.phase, "armed");
  assert.equal(run.s.episodes[KEY]?.exhausted.resetAt, 200_000);

  const next = lastStep(run.s, tickAt(wake));
  assert.deepEqual(released(next.fx), [["w4", "lead"]]);
});

test("a later reset while armed rearms the queue, with the joiner's jitter", () => {
  const armed = play(join(0, 1, 100_000, 7));
  const run = lastStep(armed.s, join(5, 2, 200_000, 9));
  assert.deepEqual(run.fx[0], { e: "rearmed", waitId: "w1", resetAt: 200_000, wakeAt: 205_009 });
  assert.deepEqual(queueOf(run.s), ["w1", "w2"]);
  assert.deepEqual(run.s.episodes[KEY]?.queue.map((w) => w.rearms), [1, 0]);
  assert.equal(run.s.episodes[KEY]?.wakeAt, 205_009);
});

test("a later reset while open rearms the rest of the queue", () => {
  const opened = play(...three, tickAt(WAKE), successAt(WAKE + 10));
  const run = lastStep(opened.s, join(WAKE + 20, 4, 300_000, 5));
  const ep = run.s.episodes[KEY];
  assert.equal(ep?.phase, "armed");
  assert.equal(ep !== undefined && "openAt" in ep, false);
  assert.deepEqual(queueOf(run.s), ["w3", "w4"]);
  assert.deepEqual(ep?.queue.map((w) => w.rearms), [1, 0]);
});

test("same reset keeps jitter", () => {
  const armed = play(join(0, 1, 100_000, 7));
  for (const resetAt of [100_000, 90_000]) {
    const run = lastStep(armed.s, join(5, 2, resetAt, 20_000));
    assert.equal(run.s.episodes[KEY]?.wakeAt, WAKE);
    assert.equal(run.s.episodes[KEY]?.jitter, 7);
    assert.deepEqual(run.fx.filter((e) => e.e === "rearmed"), []);
    assert.deepEqual(queueOf(run.s), ["w1", "w2"]);
  }
});

test("an open episode is no longer armed", () => {
  const opened = play(...three, tickAt(WAKE), successAt(WAKE + 10));
  assert.equal(opened.s.episodes[KEY]?.phase, "open");
  assert.equal(isArmed(opened.s, "anthropic"), false);
  assert.equal(evidenceEpisode(opened.s, "anthropic", OPUS, 0), undefined);
});
