import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic, fromUsage } from "../extensions/quota-wait/core/adapters/anthropic.ts";

const AT = Date.parse("2026-11-26T21:00:00Z");
const RESET_5H = "2026-11-26T23:00:00Z";
const RESET_7D = "2026-11-30T20:00:00Z";
const window = (utilization: unknown, resets_at: unknown = RESET_5H) => ({ utilization, resets_at });

test("the endpoint's percent become fractions, one reading per window, the opus window scoped", () => {
  const payload = {
    five_hour: window(100, RESET_5H),
    seven_day: window(47, RESET_7D),
    seven_day_opus: window(100, RESET_7D),
    seven_day_sonnet: null,
  };
  assert.deepEqual(fromUsage(payload, AT), [
    { provider: "anthropic", window: "5h", utilization: 1, resetAt: Date.parse(RESET_5H), observedAt: AT },
    { provider: "anthropic", window: "7d", utilization: 0.47, resetAt: Date.parse(RESET_7D), observedAt: AT },
    { provider: "anthropic", window: "7d", scope: "opus", utilization: 1, resetAt: Date.parse(RESET_7D), observedAt: AT },
  ]);
});

test("a sonnet window is scoped to sonnet", () => {
  const [r] = fromUsage({ seven_day_sonnet: window(12, RESET_7D) }, AT);
  assert.deepEqual([r?.window, r?.scope, r?.utilization], ["7d", "sonnet", 0.12]);
});

test("a payload that is no object holds no reading", () => {
  for (const payload of [{}, null, undefined, "x", 3, [], { five_hour: "full" }]) {
    assert.deepEqual(fromUsage(payload, AT), [], JSON.stringify(payload));
  }
});

test("a window without a usable utilization or reset is dropped", () => {
  const dropped = [
    { utilization: 100 },
    window(100, null),
    window(100, "soon"),
    window("abc"),
    window(null),
    window(-1),
    window(101),
    window(Number.NaN),
    {},
  ];
  for (const w of dropped) assert.deepEqual(fromUsage({ five_hour: w }, AT), [], JSON.stringify(w));
});

test("a numeric string utilization is read like a number", () => {
  assert.equal(fromUsage({ five_hour: window("47") }, AT)[0]?.utilization, 0.47);
});

test("the usage endpoint: path and headers", () => {
  const usage = anthropic.usage;
  assert.ok(usage);
  assert.equal(usage.path, "/api/oauth/usage");
  assert.deepEqual(usage.headers("t"), { authorization: "Bearer t", "anthropic-beta": "oauth-2025-04-20" });
  assert.equal(usage.parse, fromUsage);
});
