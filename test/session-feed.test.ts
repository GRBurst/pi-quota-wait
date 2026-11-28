import assert from "node:assert/strict";
import { test } from "node:test";
import { stateOf } from "../extensions/quota-wait/shell/session.ts";
import { START } from "./fake-clock.ts";
import { HEADERS, kit, MODEL, open } from "./session-kit.ts";

const ALLOWED = {
  ...HEADERS,
  "anthropic-ratelimit-unified-status": "allowed",
  "anthropic-ratelimit-unified-5h-status": "allowed",
  "anthropic-ratelimit-unified-5h-utilization": "0.42",
};

test("lastFailure kept and cleared", async () => {
  const k = kit();
  const s = await open(k);
  await s.fire("after_provider_response", { status: 429, headers: HEADERS });
  assert.deepEqual(stateOf(s.pi)?.lastFailure, { status: 429, headers: HEADERS, at: START });
  await s.fire("turn_start", {});
  assert.equal(stateOf(s.pi)?.lastFailure, undefined);
});

test("2xx feeds lastKnown and success", async () => {
  const k = kit();
  const s = await open(k);
  await s.fire("after_provider_response", { status: 200, headers: ALLOWED });
  const known = new Map(k.rt.lastKnown("anthropic").map((r) => [r.window, r]));
  assert.equal(known.get("5h")?.utilization, 0.42);
  assert.equal(known.get("7d")?.utilization, 0.47);
  assert.deepEqual(k.successes, [["anthropic", MODEL]]);
  assert.equal(stateOf(s.pi)?.lastFailure, undefined);
});

test("2xx of another provider: success only", async () => {
  const k = kit();
  const s = await open(k, { model: { provider: "router", id: "auto" } });
  await s.fire("after_provider_response", { status: 200, headers: ALLOWED });
  assert.deepEqual(k.rt.lastKnown("anthropic"), []);
  assert.deepEqual(k.successes, [["router", "auto"]]);
});

test("fake dispose order", async () => {
  const k = kit();
  const s = await open(k);
  await s.dispose();
  assert.deepEqual(s.order, ["session_start", "abort", "agent_settled", "session_shutdown"]);
});
