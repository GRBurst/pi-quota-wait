import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, type Settings } from "../extensions/quota-wait/core/settings.ts";
import { startEvent } from "../extensions/quota-wait/core/events.ts";
import type { Exhausted } from "../extensions/quota-wait/core/windows.ts";
import { createRuntime, runtime, type JoinRequest, type ProcessDeps, type Release } from "../extensions/quota-wait/shell/process.ts";
import { fakeClock, START, type FakeClock } from "./fake-clock.ts";

const settings: Settings = { ...DEFAULTS, enabled: true };
const deps = (clock: FakeClock): ProcessDeps => ({
  clock,
  agentDir: "/nonexistent",
  fetch: (() => Promise.reject(new Error("no fetch in this test"))) as typeof fetch,
  readFile: () => undefined,
});
const exhausted = (resetAt: number): Exhausted => ({ provider: "anthropic", window: "5h", resetAt, source: "failure-headers" });
const request = (waitId: string, resetAt: number): JoinRequest => ({
  waitId,
  sessionId: `s-${waitId}`,
  provider: "anthropic",
  model: "claude-opus-5-5",
  mode: "hold",
  exhausted: exhausted(resetAt),
});
const resetGlobals = (): void => {
  const g = globalThis as Record<string, unknown>;
  delete g.__quotaWait_internal_v1;
  delete g.__quotaWait_v1;
};
const iso = (ms: number): string => new Date(ms).toISOString();

// A join whose outcome the test can look at without awaiting it.
function watch(p: Promise<Release>): { result?: Release } {
  const w: { result?: Release } = {};
  void p.then((r) => (w.result = r));
  return w;
}

beforeEach(resetGlobals);

test("one runtime per process", () => {
  const clock = fakeClock();
  const a = runtime(deps(clock), settings);
  const b = runtime(deps(fakeClock(2)), settings);
  assert.equal(a, b);
  const g = globalThis as { __quotaWait_v1?: unknown };
  assert.equal(g.__quotaWait_v1, a.registry);
  assert.equal(a.registry.version, 1);
  assert.ok(Object.isFrozen(a.registry));
});

test("join resolves at release", async () => {
  const clock = fakeClock();
  const rt = createRuntime(deps(clock), settings);
  const resetAt = START + 60_000;
  const wakes: { wakeAt: number; role: string }[] = [];
  const w = watch(rt.join(request("w1", resetAt), (x) => wakes.push(x)));
  assert.equal(wakes.length, 1);
  const { wakeAt, role } = wakes[0]!;
  assert.equal(role, "lead");
  assert.ok(wakeAt >= resetAt + 5000 + 1000 && wakeAt <= resetAt + 5000 + 30_000, `wakeAt ${wakeAt - resetAt}`);

  const waits = rt.registry.waits();
  assert.ok(Object.isFrozen(waits));
  assert.deepEqual(waits, [
    {
      waitId: "w1",
      sessionId: "s-w1",
      provider: "anthropic",
      model: "claude-opus-5-5",
      window: "5h",
      resetAt: iso(resetAt),
      wakeAt: iso(wakeAt),
      since: iso(START),
      role: "lead",
      mode: "hold",
    },
  ]);

  await clock.advance(wakeAt - START - 1);
  assert.equal(w.result, undefined);
  await clock.advance(1);
  assert.deepEqual(w.result, { outcome: "resumed", role: "lead", rearms: 0, resetAt, wakeAt });
  assert.deepEqual(rt.registry.waits(), []);
});

test("release after a clock jump: no timer sleeps past a minute", async () => {
  const clock = fakeClock();
  const rt = createRuntime(deps(clock), settings);
  const resetAt = START + 3 * 3_600_000 - 40_000;
  const w = watch(rt.join(request("w1", resetAt), () => {}));
  assert.ok(clock.nextAt()! - clock.now() <= 60_000);
  clock.jump(3 * 3_600_000);
  assert.equal(w.result, undefined);
  await clock.advance(60_000);
  assert.equal((w.result as Release | undefined)?.outcome, "resumed");
});

test("cancel resolves cancelled and drops it from waits() at once", async () => {
  const clock = fakeClock();
  const rt = createRuntime(deps(clock), settings);
  const p = rt.join(request("w1", START + 60_000), () => {});
  rt.cancel("w1", "model-switch");
  assert.deepEqual(rt.registry.waits(), []);
  const r = await p;
  assert.equal(r.outcome, "cancelled");
  assert.equal(r.outcome === "cancelled" && r.reason, "model-switch");
  assert.equal(r.role, "lead");
  rt.cancel("w1", "command");
});

test("cancelAll cancels every wait of the process", async () => {
  const clock = fakeClock();
  const rt = createRuntime(deps(clock), settings);
  const a = rt.join(request("w1", START + 60_000), () => {});
  const b = rt.join(request("w2", START + 60_000), () => {});
  assert.equal(rt.cancelAll("command"), 2);
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual([ra.outcome, rb.outcome, rb.role], ["cancelled", "cancelled", "follower"]);
  assert.equal(rt.episodes().length, 0);
});

test("subscriber isolation: a throwing subscriber stops nobody; unsubscribe works", () => {
  const rt = createRuntime(deps(fakeClock()), settings);
  const seen: unknown[] = [];
  rt.registry.subscribe(() => {
    throw new Error("boom");
  });
  const off = rt.registry.subscribe((e) => seen.push(e));
  const e = startEvent(
    { ...request("w1", START), resetAt: START, wakeAt: START, window: "5h", source: "episode", role: "lead", mode: "hold" },
    START,
  );
  rt.publish(e);
  assert.deepEqual(seen, [e]);
  off();
  rt.publish(e);
  assert.equal(seen.length, 1);
});

test("onWake isolation: a throwing onWake stalls no release and no join", async () => {
  const clock = fakeClock();
  const rt = createRuntime(deps(clock), settings);
  const reset = START + 60_000;
  const boom = (): void => {
    throw new Error("stale ctx");
  };
  const a = watch(rt.join(request("w1", reset), boom));
  const heard: number[] = [];
  const b = watch(rt.join(request("w2", reset), (w) => heard.push(w.resetAt)));
  const later = reset + 60_000;
  const c = watch(rt.join(request("w3", later), () => {}));
  assert.deepEqual(heard, [reset, later], "w2 hears the re-arm after w1's onWake threw");
  assert.deepEqual(
    rt.registry.waits().map((w) => w.waitId),
    ["w1", "w2", "w3"],
  );
  await clock.advance(3_600_000);
  assert.deepEqual(
    [a, b, c].map((w) => w.result?.outcome),
    ["resumed", "resumed", "resumed"],
  );
});

test("two runtimes jitter: different wake times, both within the jitter range", () => {
  const resetAt = START + 600_000;
  const wakeOf = (seed: number): number => {
    let wake = 0;
    void createRuntime(deps(fakeClock(seed)), settings).join(request("w1", resetAt), (w) => (wake = w.wakeAt));
    return wake;
  };
  const [a, b] = [wakeOf(1), wakeOf(2)];
  assert.notEqual(a, b);
  for (const w of [a, b]) assert.ok(w >= resetAt + 5000 + 1000 && w <= resetAt + 5000 + 30_000);
});

test("observe keeps the latest reading per window; lastKnown is per provider", () => {
  const rt = createRuntime(deps(fakeClock()), settings);
  const r = (utilization: number, observedAt: number) => ({ provider: "anthropic", window: "5h" as const, utilization, resetAt: START + 1, observedAt });
  rt.observe("anthropic", [r(0.5, 1)]);
  rt.observe("anthropic", [r(0.99, 2)]);
  rt.observe("anthropic", [r(0.1, 0)]);
  assert.deepEqual(rt.lastKnown("anthropic"), [r(0.99, 2)]);
  assert.deepEqual(rt.lastKnown("other"), []);
});

test("onWake isolation: what onWake throws is logged", () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    const rt = createRuntime(deps(fakeClock()), settings);
    void rt.join(request("w1", START + 60_000), () => {
      throw new Error("stale ctx");
    });
    assert.deepEqual(
      warn.mock.calls.map((c) => c.arguments),
      [["quota-wait: a wait's display or record failed: stale ctx"]],
    );
    rt.cancelAll("command");
  } finally {
    warn.mock.restore();
  }
});
