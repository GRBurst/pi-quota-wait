import assert from "node:assert/strict";
import { test } from "node:test";
import { START } from "./fake-clock.ts";
import type { FakeSession } from "./fake-pi.ts";
import { failTurn, kit, open, RESET } from "./session-kit.ts";

const DRAFT = { type: "message", message: { role: "user", content: "earlier" } };

const settleRun = async (s: FakeSession, outcome: string): Promise<unknown> =>
  (await s.fire("agent_before_settle", { outcome, entries: [DRAFT], continue: false }))[0];

async function released(): Promise<FakeSession> {
  const k = kit();
  const s = await open(k);
  const { turn } = await failTurn(s, { entryId: "e-failed" });
  await k.clock.advance(RESET - START);
  await turn;
  return s;
}

test("continuation after release, once", async () => {
  const s = await released();
  assert.deepEqual(await settleRun(s, "error"), {
    entries: [DRAFT, { type: "context_edit", targetId: "e-failed", replacement: null }],
    continue: true,
  });
  assert.equal(await settleRun(s, "error"), undefined);
});

test("no continuation without a release", async () => {
  const k = kit();
  const s = await open(k);
  assert.equal(await settleRun(s, "error"), undefined);
});

test("no continuation for a run that did not fail", async () => {
  const s = await released();
  assert.equal(await settleRun(s, "completed"), undefined);
  assert.equal(await settleRun(s, "error"), undefined);
});

test("success clears pending", async () => {
  const s = await released();
  await s.fire("message_end", { message: { role: "assistant", stopReason: "stop" } });
  assert.equal(await settleRun(s, "error"), undefined);
});

test("a user message_end keeps pending", async () => {
  const s = await released();
  await s.fire("message_end", { message: { role: "user", content: "x" } });
  assert.notEqual(await settleRun(s, "error"), undefined);
});

test("529 clears pending", async () => {
  const s = await released();
  const { turn } = await failTurn(s, {
    status: 529,
    headers: {},
    text: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  });
  await turn;
  assert.equal(await settleRun(s, "error"), undefined);
});
