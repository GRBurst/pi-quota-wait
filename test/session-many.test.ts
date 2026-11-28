import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaWaitEvent } from "../extensions/quota-wait/core/events.ts";
import type { Wake } from "../extensions/quota-wait/shell/process.ts";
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
// action after), switching models, running the command, succeeding, quitting.
async function scenario(seed: number): Promise<QuotaWaitEvent[]> {
  const rnd = mulberry32(seed);
  const pick = (n: number): number => Math.floor(rnd() * n);
  const k = kit({ staggerMs: 1000, leadTimeoutMs: 60_000, maxWaitsPerRun: 1 + (seed % 2) }, { seed });
  const wakes = new Map<string, Wake[]>();
  const join = k.rt.join;
  k.rt.join = (r, onWake) =>
    join(r, (w) => {
      wakes.set(r.waitId, [...(wakes.get(r.waitId) ?? []), w]);
      onWake(w);
    });
  const n = 1 + pick(4);
  const ss: FakeSession[] = [];
  for (let i = 0; i < n; i++) ss.push(await open(k, { sessionId: `s${i}` }));
  const turns: (Promise<unknown> | undefined)[] = ss.map(() => undefined);
  const busy = async (i: number): Promise<boolean> => turns[i] !== undefined && !(await settled(turns[i]!));
  const SETTLE_MAX = 100;
  const later = [HOUR / 2, HOUR, 2 * HOUR];

  for (let step = 0; step < 25; step++) {
    const i = pick(n);
    const s = ss[i]!;
    switch (pick(9)) {
      case 0:
      case 1:
        if (await busy(i)) break;
        turns[i] = (await failTurn(s, pick(5) === 0 ? { headers: {} } : { headers: fiveHour(k.clock.now() + later[pick(3)]!) })).turn;
        break;
      case 2: {
        s.abort();
        await k.clock.advance(pick(SETTLE_MAX));
        await s.fire("agent_settled", { aborted: true });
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
        break;
      case 5:
        if (!(await busy(i))) await s.fire("agent_settled", { aborted: false });
        break;
      default:
        await k.clock.advance(pick(HOUR));
    }
  }
  for (const s of ss) await s.dispose();
  await k.clock.advance(ABORT_GRACE_MS + SETTLE_MAX);

  const es = k.published;
  for (const st of starts(es)) {
    assert.ok(st.wakeAt >= st.resetAt, `wakeAt before resetAt (seed ${seed})`);
    assert.equal(ends(es).filter((e) => e.waitId === st.waitId).length, 1, `one end per start (seed ${seed})`);
  }
  for (const end of ends(es)) {
    assert.equal(end.outcome === "cancelled", end.reason !== undefined, `reason iff cancelled (seed ${seed})`);
    assert.equal(starts(es).filter((e) => e.waitId === end.waitId).length, 1, `end of a started wait (seed ${seed})`);
    const last = wakes.get(end.waitId)?.at(-1);
    assert.equal(end.resetAt, new Date(last!.resetAt).toISOString(), `end.resetAt is the last re-arm's (seed ${seed})`);
    const emittedAt = k.publishedAt[es.indexOf(end)]!;
    if (end.reason === "abort" || end.reason === "shutdown")
      assert.ok(emittedAt - Date.parse(end.ts) <= ABORT_GRACE_MS + SETTLE_MAX, `deferred end in time (seed ${seed})`);
  }
  return es;
}

test("event invariants (property)", async () => {
  const seen = new Set<string>();
  for (let seed = 1; seed <= 100; seed++)
    for (const e of await scenario(seed)) seen.add(e.type === "end" ? (e.reason ?? e.outcome) : e.type === "skip" ? `skip:${e.reason}` : e.role);
  // The scenarios reach every outcome.
  for (const x of ["lead", "follower", "resumed", "abort", "shutdown", "model-switch", "command", "skip:no-reset", "skip:loop"]) assert.ok(seen.has(x), x);
});
