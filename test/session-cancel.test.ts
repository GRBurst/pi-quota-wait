import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaWaitEvent } from "../extensions/quota-wait/core/events.ts";
import { ABORT_GRACE_MS } from "../extensions/quota-wait/shell/session.ts";
import { START } from "./fake-clock.ts";
import type { FakeSession } from "./fake-pi.ts";
import { events, failTurn, kit, open, settled, type Kit } from "./session-kit.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const ends = (s: FakeSession) => events(s).filter((e): e is Extract<QuotaWaitEvent, { type: "end" }> => e.type === "end");

// A hold started at START, then a cause at START + 1000 (`t`).
async function holding(): Promise<{ k: Kit; s: FakeSession; turn: Promise<unknown[]>; t: number }> {
  const k = kit();
  const s = await open(k);
  const { turn } = await failTurn(s);
  await k.clock.advance(1000);
  return { k, s, turn, t: START + 1000 };
}

// What every cause leaves: the handler resolved, no wait, no continuation.
async function afterCause(k: Kit, s: FakeSession, turn: Promise<unknown[]>): Promise<void> {
  assert.equal(await settled(turn), true);
  assert.deepEqual(k.rt.registry.waits(), []);
}

async function noContinuation(s: FakeSession): Promise<void> {
  const [r] = await s.fire("agent_before_settle", { outcome: "error", entries: [], continue: false });
  assert.equal(r, undefined);
}

function oneEnd(k: Kit, s: FakeSession, reason: string, ts: number, at: number): void {
  const all = ends(s);
  assert.equal(all.length, 1);
  assert.equal(all[0]?.outcome, "cancelled");
  assert.equal(all[0]?.reason, reason);
  assert.equal(all[0]?.ts, iso(ts));
  assert.equal(all[0]?.waitedMs, ts - START);
  assert.equal(k.publishedAt[k.published.indexOf(all[0]!)], at);
}

test("esc then input", async () => {
  const { k, s, turn, t } = await holding();
  s.abort();
  await afterCause(k, s, turn);
  await k.clock.advance(50);
  await s.fire("agent_settled", { aborted: true });
  await k.clock.advance(450);
  assert.deepEqual(ends(s), []);
  await s.fire("input", { text: "go on", source: "interactive" });
  oneEnd(k, s, "abort", t, t + 500);
  await noContinuation(s);
});

test("esc then a new run", async () => {
  const { k, s, turn, t } = await holding();
  s.abort();
  await afterCause(k, s, turn);
  await s.fire("agent_settled", { aborted: true });
  await s.fire("before_agent_start", { prompt: "x" });
  oneEnd(k, s, "abort", t, t);
});

test("esc then silence", async () => {
  const { k, s, turn, t } = await holding();
  s.abort();
  await afterCause(k, s, turn);
  await k.clock.advance(50);
  await s.fire("agent_settled", { aborted: true });
  await k.clock.advance(ABORT_GRACE_MS - 1);
  assert.deepEqual(ends(s), []);
  await k.clock.advance(1);
  oneEnd(k, s, "abort", t, t + 50 + ABORT_GRACE_MS);
  await noContinuation(s);
});

test("quit during hold", async () => {
  const { k, s, turn, t } = await holding();
  await s.dispose("quit");
  await afterCause(k, s, turn);
  oneEnd(k, s, "shutdown", t, t);
});

test("esc then late quit", async () => {
  const { k, s, turn, t } = await holding();
  s.abort();
  await afterCause(k, s, turn);
  await s.fire("agent_settled", { aborted: true });
  await k.clock.advance(ABORT_GRACE_MS);
  await s.dispose("quit");
  oneEnd(k, s, "abort", t, t + ABORT_GRACE_MS);
});

// pi refuses to reload during a run, so it never aborts for one: the abort was an Esc.
test("esc then reload", async () => {
  const { k, s, turn, t } = await holding();
  s.abort();
  await afterCause(k, s, turn);
  await s.fire("agent_settled", { aborted: true });
  await k.clock.advance(10);
  await s.fire("session_shutdown", { reason: "reload" });
  oneEnd(k, s, "abort", t, t + 10);
});

test("abort then model_select", async () => {
  const { k, s, turn, t } = await holding();
  s.abort();
  await afterCause(k, s, turn);
  await k.clock.advance(10);
  await s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" });
  oneEnd(k, s, "abort", t, t + 10);
});

test("model switch", async () => {
  const { k, s, turn, t } = await holding();
  await s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" });
  await afterCause(k, s, turn);
  oneEnd(k, s, "model-switch", t, t);
  await noContinuation(s);
});

test("command", async () => {
  const { k, s, turn, t } = await holding();
  assert.equal(k.rt.cancelAll("command"), 1);
  await afterCause(k, s, turn);
  oneEnd(k, s, "command", t, t);
  await noContinuation(s);
});

// pi's native retry resends a 429 after a cancel; the wait must not come back in that run.
for (const [cause, cancel] of [
  ["model switch", (s: FakeSession) => s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" })],
  ["command", (s: FakeSession) => s.command("quota-wait", "cancel")],
] as const)
  test(`a cancel holds for the rest of the run: ${cause}`, async () => {
    const { k, s, turn } = await holding();
    await cancel(s);
    await afterCause(k, s, turn);
    for (const f of [{}, { headers: {} }]) {
      const retry = await failTurn(s, f);
      assert.equal(await settled(retry.turn), true);
    }
    assert.deepEqual(
      events(s).map((e) => e.type),
      ["start", "end"],
    );
    await noContinuation(s);
    await s.fire("agent_settled", { aborted: false });
    const next = await failTurn(s);
    assert.equal(await settled(next.turn), false, "a new run holds again");
    assert.deepEqual(
      events(s).map((e) => e.type),
      ["start", "end", "start"],
    );
    k.rt.cancelAll("command");
    await next.turn;
  });
