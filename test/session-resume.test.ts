import assert from "node:assert/strict";
import { test } from "node:test";
import { START } from "./fake-clock.ts";
import type { FakeSession } from "./fake-pi.ts";
import { events, failTurn, HEADERS, kit, open, RESET, settled } from "./session-kit.ts";

const DRAFT = { type: "message", message: { role: "user", content: "earlier" } };
const HOUR = 60 * 60 * 1000;
const secs = (ms: number): string => String(ms / 1000);
/** The fixture with its 5h window rejected until `resetMs`. */
const fiveHour = (resetMs: number): Record<string, string> => ({
  ...HEADERS,
  "anthropic-ratelimit-unified-5h-reset": secs(resetMs),
  "anthropic-ratelimit-unified-reset": secs(resetMs),
});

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

// The resend after a release fails on the window again (a later reset): a second hold.
async function reHeld(s: FakeSession): Promise<{ turn: Promise<unknown[]> }> {
  const { turn } = await failTurn(s, { entryId: "e-again", headers: fiveHour(RESET + HOUR) });
  assert.equal(await settled(turn), false);
  return { turn };
}

for (const [cause, cancel] of [
  ["model switch", (s: FakeSession) => s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" })],
  ["command", (s: FakeSession) => s.command("quota-wait", "cancel")],
] as const)
  test(`a cancel of the second hold leaves no continuation: ${cause}`, async () => {
    const s = await released();
    const { turn } = await reHeld(s);
    await cancel(s);
    await turn;
    assert.equal(events(s).at(-1)?.type, "end");
    assert.equal(await settleRun(s, "error"), undefined);
  });

test("a loop skip after a release leaves no continuation", async () => {
  const k = kit({ maxWaitsPerRun: 1 });
  const s = await open(k);
  const first = await failTurn(s, { entryId: "e-failed" });
  await k.clock.advance(RESET - START);
  await first.turn;
  const { turn } = await failTurn(s, { entryId: "e-again", headers: fiveHour(RESET + HOUR) });
  assert.equal(await settled(turn), true);
  assert.deepEqual(
    events(s).map((e) => (e.type === "skip" ? `skip:${e.reason}` : e.type)),
    ["start", "end", "skip:loop"],
  );
  assert.equal(await settleRun(s, "error"), undefined);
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
