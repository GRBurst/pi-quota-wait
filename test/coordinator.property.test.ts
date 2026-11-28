import { test } from "node:test";
import assert from "node:assert/strict";
import { initial, REARM_TOLERANCE_MS, reduce, type CoordState, type Effect, type Episode, type Input } from "../extensions/quota-wait/core/coordinator.ts";
import { episodeKey, type Exhausted } from "../extensions/quota-wait/core/windows.ts";
import { mulberry32 } from "./prng.ts";

const WINDOWS: readonly Pick<Exhausted, "window" | "scope">[] = [{ window: "5h" }, { window: "7d" }, { window: "7d", scope: "opus" }];
const MODELS = ["claude-opus-5-5", "claude-sonnet-4-6"];

const queuedIds = (s: CoordState): Set<string> =>
  new Set(Object.values(s.episodes).flatMap((ep) => ep.queue.map((w) => w.waitId)));

// When something is next due to happen to an episode, by the rules of the spec.
const dueOf = (ep: Episode, staggerMs: number, leadTimeoutMs: number): number => {
  if (ep.phase === "armed") return ep.wakeAt;
  if (ep.phase === "lead-out") return ep.leadAt + leadTimeoutMs;
  return ep.openAt + ep.releasedSinceOpen * staggerMs;
};

// What the generated sequences reach, summed over all seeds.
const reached = { leads: 0, followers: 0, rearmed: 0, left: 0, rearmedWhileLeadOut: 0, openedBySuccess: 0, openedByTimeout: 0, drained: 0 };

function scenario(seed: number): void {
  const rnd = mulberry32(seed);
  const int = (n: number): number => Math.floor(rnd() * n);
  const cfg = { marginMs: int(6000), staggerMs: int(2001), leadTimeoutMs: 1 + int(100_000) };
  const j0 = 1000;
  const j1 = j0 + int(30_000);
  const note = `seed ${seed}`;

  let s = initial;
  let now = 0;
  let lastTimer: number | undefined;
  let joins = 0;
  const joined: string[] = [];
  const keyOf = new Map<string, string>();
  const rearmedCount = new Map<string, number>();
  const released = new Set<string>();
  const left = new Set<string>();
  const leadsThisArm = new Map<string, number>();
  const latestReset = new Map<string, number>(); // of the joins to an episode that is still there

  const wakeInBounds = (resetAt: number, wakeAt: number, what: string): void => {
    assert.ok(wakeAt - resetAt >= cfg.marginMs + j0 && wakeAt - resetAt <= cfg.marginMs + j1, `${note}: ${what} wakeAt ${wakeAt - resetAt} after reset`);
  };

  const apply = (i: Input): void => {
    const pre = s;
    if (i.t === "join") {
      const key = episodeKey(i.exhausted);
      latestReset.set(key, Math.max(latestReset.get(key) ?? 0, i.exhausted.resetAt));
    }
    const run = reduce(pre, i, cfg);
    s = run.s;
    const preQueued = queuedIds(pre);
    const postQueued = queuedIds(s);

    for (const e of run.fx as readonly Effect[]) {
      if (e.e === "rearmed") {
        assert.ok(preQueued.has(e.waitId), `${note}: rearmed a waiter that was not queued`);
        rearmedCount.set(e.waitId, (rearmedCount.get(e.waitId) ?? 0) + 1);
        reached.rearmed++;
        if (Object.values(pre.episodes).some((ep) => ep.phase === "lead-out" && ep.queue.some((w) => w.waitId === e.waitId))) reached.rearmedWhileLeadOut++;
        wakeInBounds(e.resetAt, e.wakeAt, "rearmed");
      }
    }
    const releasedNow = run.fx.flatMap((e) => (e.e === "release" ? [e] : []));
    for (const r of releasedNow) {
      assert.ok(!released.has(r.waitId) && !left.has(r.waitId), `${note}: ${r.waitId} released twice or after leaving`);
      released.add(r.waitId);
      if (r.role === "lead") reached.leads++;
      else reached.followers++;
      assert.ok(i.at >= r.wakeAt, `${note}: released ${r.wakeAt - i.at} ms before its wake time`);
      wakeInBounds(r.resetAt, r.wakeAt, "release");
      assert.equal(r.rearms, rearmedCount.get(r.waitId) ?? 0, `${note}: rearms of ${r.waitId} without a rearmed effect`);
      const before = pre.episodes[keyOf.get(r.waitId)!];
      assert.ok(before !== undefined && before.queue.some((w) => w.waitId === r.waitId), `${note}: released from nowhere`);
      if (r.role === "lead") {
        assert.equal(before.phase, "armed", `${note}: a lead out of phase ${before.phase}`);
        assert.ok(i.at >= before.wakeAt);
        leadsThisArm.set(before.key, (leadsThisArm.get(before.key) ?? 0) + 1);
        assert.ok((leadsThisArm.get(before.key) ?? 0) <= 1, `${note}: two leads in one armed phase`);
      } else {
        assert.notEqual(before.phase, "armed", `${note}: a follower before the lead`);
      }
    }

    // A waiter leaves the queues only by release or by its own leave.
    for (const id of preQueued) {
      if (postQueued.has(id) || released.has(id)) continue;
      assert.ok(i.t === "leave" && i.waitId === id, `${note}: ${id} vanished`);
      left.add(id);
      reached.left++;
    }
    for (const id of postQueued) assert.ok(preQueued.has(id) || (i.t === "join" && i.waitId === id), `${note}: ${id} appeared`);

    for (const key of latestReset.keys()) if (s.episodes[key] === undefined) latestReset.delete(key);
    for (const ep of Object.values(s.episodes)) {
      // The episode waits for a reset within the re-arm tolerance of the latest one (L3).
      const latest = latestReset.get(ep.key) ?? Number.NaN;
      assert.ok(ep.exhausted.resetAt <= latest && latest - ep.exhausted.resetAt <= REARM_TOLERANCE_MS, `${note}: an episode waits for the latest reset ${ep.exhausted.resetAt} vs ${latest}`);
      const was = pre.episodes[ep.key];
      if (was?.phase === "lead-out" && ep.phase === "open") {
        if (i.t === "success") reached.openedBySuccess++;
        else reached.openedByTimeout++;
      }
      if (ep.phase === "armed") leadsThisArm.set(ep.key, 0);
      wakeInBounds(ep.exhausted.resetAt, ep.wakeAt, "episode");
      for (const w of ep.queue) assert.equal(w.rearms, rearmedCount.get(w.waitId) ?? 0, `${note}: rearms of ${w.waitId}`);
      if (ep.phase === "open" && ep.releasedSinceOpen > 0) {
        assert.ok(ep.openAt + (ep.releasedSinceOpen - 1) * cfg.staggerMs <= i.at, `${note}: followers released faster than staggerMs`);
      }
    }

    const timers = run.fx.flatMap((e) => (e.e === "timer" ? [e.at] : []));
    const episodes = Object.values(s.episodes);
    assert.equal(timers.length, episodes.length === 0 ? 0 : 1, `${note}: one timer while an episode is left`);
    lastTimer = timers[0];
    if (timers[0] !== undefined) {
      assert.equal(timers[0], Math.min(...episodes.map((ep) => dueOf(ep, cfg.staggerMs, cfg.leadTimeoutMs))), `${note}: timer is the earliest due time`);
    }
  };

  const steps = 5 + int(40);
  for (let n = 0; n < steps; n++) {
    now += int(40_000);
    if (lastTimer !== undefined && rnd() < 0.4) now = Math.max(now, lastTimer);
    const kind = int(100);
    if (kind < 45 || joined.length === 0) {
      const id = `w${joins++}`;
      const w = WINDOWS[int(WINDOWS.length)]!;
      const exhausted: Exhausted = { provider: "anthropic", ...w, resetAt: now + 1 + int(200_000), source: "failure-headers" };
      keyOf.set(id, episodeKey(exhausted));
      joined.push(id);
      apply({ t: "join", at: now, waitId: id, sessionId: `s${id}`, exhausted, jitter: j0 + int(j1 - j0 + 1), ...(rnd() < 0.2 ? { head: true } : {}) });
    } else if (kind < 65) {
      apply({ t: "tick", at: now });
    } else if (kind < 80) {
      apply({ t: "success", at: now, provider: "anthropic", model: MODELS[int(MODELS.length)]! });
    } else {
      apply({ t: "leave", at: now, waitId: joined[int(joined.length)]! });
    }
  }

  // Drain: with no success and no join, ticking at each timer empties the state.
  const bound = 4 * joined.length + 10;
  for (let guard = 0; Object.keys(s.episodes).length > 0; guard++) {
    assert.ok(guard < bound && lastTimer !== undefined, `${note}: the state does not drain`);
    now = Math.max(now, lastTimer);
    apply({ t: "tick", at: now });
  }
  reached.drained++;
  assert.equal(released.size + left.size, joined.length, `${note}: every waiter is released or has left`);
  for (const id of joined) assert.ok(released.has(id) !== left.has(id), `${note}: ${id} released and left, or neither`);
}

test("coordinator properties", () => {
  const seeds = 300;
  for (let seed = 1; seed <= seeds; seed++) scenario(seed);
  // The sequences are random; they must still visit every transition many times.
  assert.equal(reached.drained, seeds);
  for (const [what, n] of Object.entries(reached)) assert.ok(n >= 50, `only ${n} ${what} in ${seeds} sequences`);
});
