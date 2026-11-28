import assert from "node:assert/strict";
import { test } from "node:test";
import { START } from "./fake-clock.ts";
import type { FakeSession } from "./fake-pi.ts";
import { failTurn, HEADERS, kit, open, RESET } from "./session-kit.ts";

const ALLOWED = { ...HEADERS, "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-5h-status": "allowed" };

const warming = async (s: FakeSession): Promise<unknown> =>
  (await s.fire("cache_warming_decision", { warmCost: 1, missCost: 2, continuationProbability: 0.5, action: "warm" }))[0];

test("warming stop", async () => {
  const k = kit({ staggerMs: 1000 });
  const [s1, s2, s3, idle] = [await open(k, { sessionId: "s1" }), await open(k, { sessionId: "s2" }), await open(k, { sessionId: "s3" }), await open(k, { sessionId: "s4" })];
  const other = await open(k, { sessionId: "s5", model: { provider: "openai", id: "gpt-5" } });

  assert.equal(await warming(idle!), undefined, "no episode");

  const turns = [(await failTurn(s1!)).turn, (await failTurn(s2!)).turn, (await failTurn(s3!)).turn];
  assert.deepEqual(await warming(s1!), { action: "stop" }, "waiting");
  assert.deepEqual(await warming(idle!), { action: "stop" }, "armed");
  assert.equal(await warming(other), undefined, "armed, another provider");

  await k.clock.advance(RESET - START);
  await turns[0];
  assert.deepEqual(await warming(s1!), { action: "stop" }, "lead-out, the released lead");
  assert.deepEqual(await warming(idle!), { action: "stop" }, "lead-out");

  await s1!.fire("after_provider_response", { status: 200, headers: ALLOWED });
  await turns[1];
  assert.deepEqual(k.rt.registry.waits().map((w) => w.sessionId), ["s3"]);
  assert.equal(await warming(idle!), undefined, "open");
  assert.equal(await warming(s2!), undefined, "open, released follower");
  assert.deepEqual(await warming(s3!), { action: "stop" }, "open, still waiting");
});

test("warming while off", async () => {
  const k = kit({ enabled: false });
  const s = await open(k);
  assert.equal(await warming(s), undefined);
});
