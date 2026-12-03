import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { QuotaWaitEvent } from "../extensions/quota-wait/core/events.ts";
import { REARM_TOLERANCE_MS } from "../extensions/quota-wait/core/coordinator.ts";
import { ABORT_GRACE_MS, stateOf } from "../extensions/quota-wait/shell/session.ts";
import { START } from "./fake-clock.ts";
import type { FakeSession } from "./fake-pi.ts";
import { mulberry32 } from "./prng.ts";
import { events, failTurn, HEADERS, kit, open, RESET, settled, type Kit } from "./session-kit.ts";

const HOUR = 60 * 60 * 1000;
const secs = (ms: number): string => String(ms / 1000);
const fiveHour = (resetMs: number): Record<string, string> => ({
  ...HEADERS,
  "anthropic-ratelimit-unified-5h-reset": secs(resetMs),
  "anthropic-ratelimit-unified-reset": secs(resetMs),
});
const ALLOWED = { ...HEADERS, "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-5h-status": "allowed" };

type Start = Extract<QuotaWaitEvent, { type: "start" }>;
type End = Extract<QuotaWaitEvent, { type: "end" }>;
const starts = (es: QuotaWaitEvent[]): Start[] => es.filter((e): e is Start => e.type === "start");
const ends = (es: QuotaWaitEvent[]): End[] => es.filter((e): e is End => e.type === "end");

// Resolution times of each session's held turn.
function track(k: Kit, turns: Promise<unknown>[]): (number | undefined)[] {
  const at: (number | undefined)[] = turns.map(() => undefined);
  turns.forEach((t, i) => void t.then(() => (at[i] = k.clock.now())));
  return at;
}

async function fiveHolding(k: Kit): Promise<{ ss: FakeSession[]; turns: Promise<unknown[]>[] }> {
  const ss: FakeSession[] = [];
  const turns: Promise<unknown[]>[] = [];
  for (let i = 1; i <= 5; i++) {
    const s = await open(k, { sessionId: `s${i}` });
    ss.push(s);
    turns.push((await failTurn(s)).turn);
  }
  return { ss, turns };
}

test("five sessions lead first", async () => {
  const k = kit({ staggerMs: 1000 });
  const { ss, turns } = await fiveHolding(k);
  const at = track(k, turns);
  assert.deepEqual(
    starts(k.published).map((e) => `${e.sessionId}:${e.role}`),
    ["s1:lead", "s2:follower", "s3:follower", "s4:follower", "s5:follower"],
  );
  await k.clock.advance(RESET - START);
  assert.deepEqual(at, [RESET, undefined, undefined, undefined, undefined]);
  await k.clock.advance(5000);
  assert.deepEqual(at.slice(1), [undefined, undefined, undefined, undefined]);
  const open = k.clock.now();
  await ss[0]!.fire("after_provider_response", { status: 200, headers: ALLOWED });
  await k.clock.advance(10_000);
  assert.deepEqual(at, [RESET, open, open + 1000, open + 2000, open + 3000]);
  assert.deepEqual(
    ends(k.published).map((e) => `${e.sessionId}:${e.role}`),
    ["s1:lead", "s2:follower", "s3:follower", "s4:follower", "s5:follower"],
  );
});

test("lead re-fails", async () => {
  const k = kit({ staggerMs: 1000 });
  const { ss, turns } = await fiveHolding(k);
  await k.clock.advance(RESET - START);
  await turns[0];
  const later = RESET + HOUR;
  const again = await failTurn(ss[0]!, { headers: fiveHour(later) });
  const second = starts(events(ss[0]!)).at(-1);
  assert.equal(second?.role, "lead");
  assert.equal(second?.resetAt, new Date(later).toISOString());
  await k.clock.advance(later - k.clock.now());
  assert.equal(await settled(again.turn), true);
  assert.equal(await settled(turns[1]!), false);
  await ss[0]!.fire("after_provider_response", { status: 200, headers: ALLOWED });
  await k.clock.advance(10_000);
  for (const s of ss.slice(1)) {
    const [end] = ends(events(s));
    assert.equal(end?.outcome, "resumed");
    assert.equal(end?.rearms, 1);
    assert.equal(end?.resetAt, new Date(later).toISOString());
    assert.equal(stateOf(s.pi)?.waitsThisRun, 1);
  }
  assert.equal(stateOf(ss[0]!.pi)?.waitsThisRun, 2);
});

// s1 released as the lead of its episode at RESET.
async function releasedLead(k: Kit): Promise<FakeSession> {
  const s1 = await open(k, { sessionId: "s1" });
  const { turn } = await failTurn(s1);
  await k.clock.advance(RESET - START);
  await turn;
  assert.notEqual(stateOf(s1.pi)?.leadOf, undefined);
  return s1;
}

for (const [cause, cancel] of [
  ["model switch", (s: FakeSession) => s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" })],
  ["command", (s: FakeSession) => s.command("quota-wait", "cancel")],
  ["esc", async (s: FakeSession) => s.abort()],
] as const)
  test(`a cancelled re-hold gives up the head: ${cause}`, async () => {
    const k = kit();
    const s1 = await releasedLead(k);
    const again = await failTurn(s1, { headers: fiveHour(RESET + HOUR) });
    await cancel(s1);
    await again.turn;
    assert.equal(stateOf(s1.pi)?.leadOf, undefined);
  });

test("the end of the run gives up the head", async () => {
  const k = kit();
  const s1 = await releasedLead(k);
  await s1.fire("agent_settled", { aborted: false });
  const s2 = await open(k, { sessionId: "s2" });
  await failTurn(s2, { headers: fiveHour(RESET + HOUR) });
  await failTurn(s1, { headers: fiveHour(RESET + HOUR) });
  assert.deepEqual(
    k.rt.registry.waits().map((w) => `${w.sessionId}:${w.role}`),
    ["s2:lead", "s1:follower"],
  );
  k.rt.cancelAll("command");
});

test("a session whose UI throws: one start, nobody stalls", async () => {
  const k = kit({ staggerMs: 1000 });
  const s1 = await open(k, { sessionId: "s1" });
  s1.ctx.ui.setStatus = () => {
    throw new Error("stale ctx");
  };
  const t1 = await failTurn(s1);
  const s2 = await open(k, { sessionId: "s2" });
  const t2 = await failTurn(s2, { headers: fiveHour(RESET + HOUR) });
  assert.equal(await settled(t1.turn), false, "s1 holds");
  assert.equal(await settled(t2.turn), false, "s2 holds");
  assert.deepEqual(
    starts(k.published).map((e) => e.sessionId),
    ["s1", "s2"],
  );
  await k.clock.advance(RESET + HOUR - START);
  assert.equal(await settled(t1.turn), true, "the lead resumes at the re-armed reset");
  await s1.fire("after_provider_response", { status: 200, headers: ALLOWED });
  await k.clock.advance(10_000);
  assert.equal(await settled(t2.turn), true);
  assert.deepEqual(
    ends(k.published).map((e) => `${e.sessionId}:${e.outcome}`),
    ["s1:resumed", "s2:resumed"],
  );
});

test("a session whose appendEntry throws still holds and resumes", async () => {
  const k = kit({ resumeAfterRestart: true });
  const failed = [
    { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "assistant", stopReason: "error" } },
  ];
  const s = await open(k, { branch: failed });
  Object.assign(s.pi, {
    appendEntry: () => {
      throw new Error("disk full");
    },
  });
  const { turn } = await failTurn(s);
  assert.equal(await settled(turn), false);
  await k.clock.advance(RESET - START);
  assert.equal(await settled(turn), true);
  assert.deepEqual(
    events(s).map((e) => (e.type === "end" ? e.outcome : e.type)),
    ["start", "resumed"],
  );
});

// One random scenario: sessions failing, aborting (with or without a user
// action after), switching models, running the command, answering, settling,
// quitting. A model of each session, built from the scenario's own inputs and
// the published events alone, says what its next failure and its settle may do.
async function scenario(seed: number, reached: Set<string>): Promise<QuotaWaitEvent[]> {
  const rnd = mulberry32(seed);
  const pick = (n: number): number => Math.floor(rnd() * n);
  const maxWaits = 1 + (seed % 2);
  const k = kit({ staggerMs: 1000, leadTimeoutMs: 60_000, maxWaitsPerRun: maxWaits }, { seed });
  const n = 1 + pick(4);
  const ss: FakeSession[] = [];
  for (let i = 0; i < n; i++) ss.push(await open(k, { sessionId: `s${i}` }));
  const turns: (Promise<unknown> | undefined)[] = ss.map(() => undefined);
  const busy = async (i: number): Promise<boolean> => turns[i] !== undefined && !(await settled(turns[i]!));
  const SETTLE_MAX = 100;
  const later = [HOUR / 2, HOUR, 2 * HOUR];

  // The model. Every reset the headers named; per session and run: a
  // release no failure, answer or settle has followed yet (a continuation is
  // owed), a release at all, a hold the user cancelled, the holds started.
  const named = new Set<number>();
  const owed = ss.map(() => false);
  const released = ss.map(() => false);
  const cancelled = ss.map(() => false);
  const holds = ss.map(() => 0);
  let read = 0;
  const catchUp = (): void => {
    for (; read < k.published.length; read++) {
      const e = k.published[read]!;
      const i = Number(e.sessionId.slice(1));
      if (e.type === "start") assert.ok(++holds[i]! <= maxWaits, `at most maxWaitsPerRun holds a run (seed ${seed})`);
      if (e.type !== "end") continue;
      if (e.outcome === "resumed") owed[i] = released[i] = true;
      else if (e.reason === "command" || e.reason === "model-switch") cancelled[i] = true;
    }
  };
  const settle = async (i: number, outcome: "error" | "completed" | "aborted"): Promise<void> => {
    catchUp();
    const [r] = await ss[i]!.fire("agent_before_settle", { outcome, entries: [], continue: false });
    const due = owed[i]! && outcome === "error";
    assert.equal(r !== undefined, due, `a continuation iff a release owes one (seed ${seed})`);
    if (outcome === "error") reached.add(due ? "continuation" : released[i] ? "no continuation after a later failure" : "no continuation");
    await ss[i]!.fire("agent_settled", { aborted: outcome === "aborted" });
    owed[i] = released[i] = cancelled[i] = false;
    holds[i] = 0;
  };

  for (let step = 0; step < 25; step++) {
    const i = pick(n);
    const s = ss[i]!;
    switch (pick(9)) {
      case 0:
      case 1: {
        if (await busy(i)) break;
        catchUp();
        owed[i] = false; // the resend failed: only a release of this failure owes one
        const reset = pick(5) === 0 ? undefined : k.clock.now() + later[pick(3)]!;
        if (reset !== undefined) named.add(reset);
        const from = k.published.length;
        turns[i] = (await failTurn(s, { headers: reset === undefined ? {} : fiveHour(reset) })).turn;
        if (!cancelled[i]) break;
        reached.add("failure after a cancel");
        assert.equal(await settled(turns[i]!), true, `a cancelled run holds no more (seed ${seed})`);
        assert.deepEqual(
          k.published.slice(from).filter((e) => e.sessionId === `s${i}`),
          [],
          `a cancelled run tells no more (seed ${seed})`,
        );
        break;
      }
      case 2: {
        s.abort();
        await k.clock.advance(pick(SETTLE_MAX));
        await settle(i, "aborted");
        s.startRun();
        if (pick(2) === 0) {
          await k.clock.advance(pick(3000));
          await s.fire("input", { text: "x", source: "interactive" });
        }
        break;
      }
      case 3:
        if (pick(2) === 0) await s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" });
        else k.rt.cancelAll("command");
        break;
      case 4:
        await s.fire("after_provider_response", { status: 200, headers: ALLOWED });
        named.add(RESET); // the answer's headers name the fixture's reset
        if (await busy(i)) break;
        await s.fire("message_end", { message: { role: "assistant", stopReason: "stop" } });
        catchUp();
        owed[i] = false;
        break;
      case 5:
        if (!(await busy(i))) await settle(i, pick(2) === 0 ? "error" : "completed");
        break;
      default:
        await k.clock.advance(pick(HOUR));
    }
  }
  for (const s of ss) await s.dispose();
  await k.clock.advance(ABORT_GRACE_MS + SETTLE_MAX);
  catchUp();

  const es = k.published;
  const ms = (iso: string): number => Date.parse(iso);
  for (const st of starts(es)) {
    assert.ok(st.wakeAt >= st.resetAt, `wakeAt before resetAt (seed ${seed})`);
    assert.ok(named.has(ms(st.resetAt)), `a start's reset is one the headers named (seed ${seed})`);
    assert.equal(ends(es).filter((e) => e.waitId === st.waitId).length, 1, `one end per start (seed ${seed})`);
  }
  for (const end of ends(es)) {
    assert.equal(end.outcome === "cancelled", end.reason !== undefined, `reason iff cancelled (seed ${seed})`);
    const own = starts(es).filter((e) => e.waitId === end.waitId);
    assert.equal(own.length, 1, `end of a started wait (seed ${seed})`);
    const st = own[0]!;
    // A re-arm takes a later joiner's reset, more than the tolerance later each time.
    const [from, to] = [ms(st.resetAt), ms(end.resetAt)];
    if (end.rearms === 0) assert.equal(to, from, `no re-arm keeps the start's reset (seed ${seed})`);
    else {
      reached.add("rearm");
      assert.ok(to - from > end.rearms * REARM_TOLERANCE_MS, `each re-arm moves the reset on (seed ${seed})`);
      const joiner = starts(es).find((j) => j.waitId !== end.waitId && ms(j.resetAt) === to && ms(j.ts) >= ms(st.ts) && ms(j.ts) <= ms(end.ts));
      assert.ok(joiner !== undefined, `a re-arm's reset is a joiner's during the wait (seed ${seed})`);
    }
    const emittedAt = k.publishedAt[es.indexOf(end)]!;
    if (end.outcome === "resumed") assert.ok(emittedAt >= to + k.settings.marginMs, `no release before the reset (seed ${seed})`);
    if (end.reason === "abort" || end.reason === "shutdown")
      assert.ok(emittedAt - ms(end.ts) <= ABORT_GRACE_MS + SETTLE_MAX, `deferred end in time (seed ${seed})`);
  }
  return es;
}

test("event invariants (property)", async () => {
  const seen = new Set<string>();
  const reached = new Set<string>();
  for (let seed = 1; seed <= 100; seed++)
    for (const e of await scenario(seed, reached)) seen.add(e.type === "end" ? (e.reason ?? e.outcome) : e.type === "skip" ? `skip:${e.reason}` : e.role);
  // The scenarios reach every outcome and every case of the model.
  for (const x of ["lead", "follower", "resumed", "abort", "shutdown", "model-switch", "command", "skip:no-reset", "skip:loop"]) assert.ok(seen.has(x), x);
  for (const x of ["continuation", "no continuation after a later failure", "no continuation", "failure after a cancel", "rearm"]) assert.ok(reached.has(x), x);
});

test("a display that fails to clear still ends the wait", async () => {
  const warn = mock.method(console, "warn", () => {});
  try {
    const k = kit();
    const s = await open(k);
    const setStatus = s.ctx.ui.setStatus;
    s.ctx.ui.setStatus = (...args: unknown[]) => {
      if (args[1] === undefined) throw new Error("stale ctx");
      setStatus(...args);
    };
    const { turn } = await failTurn(s);
    await k.clock.advance(RESET - START);
    assert.equal(await settled(turn), true);
    assert.deepEqual(
      events(s).map((e) => (e.type === "end" ? e.outcome : e.type)),
      ["start", "resumed"],
    );
    assert.equal(stateOf(s.pi)?.current, undefined, "the session waits no more");
    await s.fire("after_provider_response", { status: 200, headers: ALLOWED });
    const warming = await s.fire("cache_warming_decision", { warmCost: 1, missCost: 2, continuationProbability: 0.5, action: "warm" });
    assert.equal(warming[0], undefined, "warming goes on");
    assert.deepEqual(
      s.ui.calls.filter(([m]) => m === "notify"),
      [["notify", "quota-wait: a wait's display failed: stale ctx", "warning"]],
      "told through the session's own warning",
    );
    assert.equal(warn.mock.callCount(), 0, "never on the raw console (it would write over the TUI)");
    await s.dispose();
  } finally {
    warn.mock.restore();
  }
});

// A display that fails when the wait begins: the wait goes on and resumes. A
// top-level session says so its own way; a child says nothing (its stderr is
// the parent's terminal).
for (const [name, o, told] of [
  ["tui", { mode: "tui", hasUI: true }, "notify"],
  ["print", { mode: "print", hasUI: false }, "stderr"],
  ["child", { mode: "tui", hasUI: true, sessionFile: "/s/sessions/p/subagents/parent/child.jsonl" }, "nothing"],
] as const) {
  test(`a display that fails at the start: ${name} tells ${told}`, async () => {
    const warn = mock.method(console, "warn", () => {});
    try {
      const k = kit();
      const s = await open(k, o);
      s.ctx.ui.setStatus = () => {
        throw new Error("boom");
      };
      const { turn } = await failTurn(s);
      await k.clock.advance(RESET - START);
      assert.equal(await settled(turn), true);
      assert.deepEqual(
        events(s).map((e) => (e.type === "end" ? e.outcome : e.type)),
        ["start", "resumed"],
      );
      const line = "quota-wait: a wait's display or record failed: boom";
      const notified = s.ui.calls.filter(([m]) => m === "notify").map(([, text]) => text);
      assert.deepEqual(notified, told === "notify" ? [line] : []);
      assert.deepEqual(k.stderr, told === "stderr" ? [line] : []);
      assert.equal(warn.mock.callCount(), 0);
      await s.dispose();
    } finally {
      warn.mock.restore();
    }
  });
}
