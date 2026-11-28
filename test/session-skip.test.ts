import assert from "node:assert/strict";
import { test } from "node:test";
import { START } from "./fake-clock.ts";
import { events, failTurn, HEADERS, kit, MODEL, open, settled } from "./session-kit.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const secs = (ms: number): string => String(ms / 1000);

/** The fixture with its 5h window rejected until `resetMs`. */
const fiveHour = (resetMs: number): Record<string, string> => ({
  ...HEADERS,
  "anthropic-ratelimit-unified-5h-reset": secs(resetMs),
  "anthropic-ratelimit-unified-reset": secs(resetMs),
});

test("beyond max wait skip", async () => {
  const k = kit();
  const s = await open(k);
  const reset = START + 3 * DAY;
  const { turn } = await failTurn(s, {
    headers: {
      ...HEADERS,
      "anthropic-ratelimit-unified-5h-status": "allowed",
      "anthropic-ratelimit-unified-5h-utilization": "0.3",
      "anthropic-ratelimit-unified-7d-status": "rejected",
      "anthropic-ratelimit-unified-7d-utilization": "1.0",
      "anthropic-ratelimit-unified-7d-reset": secs(reset),
      "anthropic-ratelimit-unified-representative-claim": "seven_day",
      "anthropic-ratelimit-unified-reset": secs(reset),
    },
  });
  assert.equal(await settled(turn), true);
  assert.deepEqual(events(s), [
    {
      v: 1,
      ts: iso(START),
      type: "skip",
      sessionId: "s1",
      provider: "anthropic",
      model: MODEL,
      window: "7d",
      resetAt: iso(reset),
      reason: "beyond-max-wait",
    },
  ]);
  assert.deepEqual(k.rt.registry.waits(), []);
});

test("one no-reset skip per run", async () => {
  const k = kit();
  const s = await open(k);
  for (let i = 0; i < 3; i++) await (await failTurn(s, { headers: {} })).turn;
  assert.deepEqual(events(s), [
    { v: 1, ts: iso(START), type: "skip", sessionId: "s1", provider: "anthropic", model: MODEL, reason: "no-reset" },
  ]);
  await s.fire("agent_settled", { aborted: false });
  await (await failTurn(s, { headers: {} })).turn;
  assert.deepEqual(
    events(s).map((e) => e.type === "skip" && e.reason),
    ["no-reset", "no-reset"],
  );
});

test("loop skip after maxWaitsPerRun", async () => {
  const k = kit({ maxWaitsPerRun: 3 });
  const s = await open(k);
  for (let i = 0; i < 3; i++) {
    const { turn } = await failTurn(s, { headers: fiveHour(k.clock.now() + HOUR) });
    assert.equal(await settled(turn), false);
    await k.clock.advance(HOUR);
    await turn;
  }
  const { turn } = await failTurn(s, { headers: fiveHour(k.clock.now() + HOUR) });
  assert.equal(await settled(turn), true);
  assert.deepEqual(
    events(s).map((e) => (e.type === "skip" ? `skip:${e.reason}` : e.type)),
    ["start", "end", "start", "end", "start", "end", "skip:loop"],
  );
  const loop = events(s).at(-1);
  assert.equal(loop?.type === "skip" && loop.window, undefined);
  await s.fire("agent_settled", { aborted: false });
  const again = await failTurn(s, { headers: fiveHour(k.clock.now() + HOUR) });
  assert.equal(await settled(again.turn), false);
});
