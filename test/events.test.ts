import { test } from "node:test";
import assert from "node:assert/strict";
import { CHANNEL, endEvent, skipEvent, startEvent } from "../extensions/quota-wait/core/events.ts";

const who = { sessionId: "s1", provider: "anthropic", model: "claude-opus-5-5" };
const NOW = Date.parse("2026-11-26T21:00:00Z");
const RESET = Date.parse("2026-11-26T23:00:00Z");
const WAKE = Date.parse("2026-11-26T23:00:17Z");

const start = (extra: { scope?: string } = {}) =>
  startEvent(
    {
      ...who,
      waitId: "qw-1",
      window: "5h",
      resetAt: RESET,
      wakeAt: WAKE,
      source: "failure-headers",
      role: "lead",
      mode: "hold",
      ...extra,
    },
    NOW,
  );

const end = (outcome: { outcome: "resumed" } | { outcome: "cancelled"; reason: "abort" }, now = NOW) =>
  endEvent(
    { ...who, waitId: "qw-1", window: "5h", resetAt: RESET, waitedMs: 7_200_000, rearms: 1, role: "lead", mode: "hold", ...outcome },
    now,
  );

test("the channel is versioned", () => {
  assert.equal(CHANNEL, "quota-wait:v1");
});

test("startEvent stamps v, ts and ISO times", () => {
  assert.deepEqual(start(), {
    v: 1,
    ts: "2026-11-26T21:00:00.000Z",
    type: "start",
    ...who,
    waitId: "qw-1",
    window: "5h",
    resetAt: "2026-11-26T23:00:00.000Z",
    wakeAt: "2026-11-26T23:00:17.000Z",
    source: "failure-headers",
    role: "lead",
    mode: "hold",
  });
});

test("an absent scope is omitted, not undefined", () => {
  assert.equal("scope" in start(), false);
  assert.equal(start({ scope: "opus" }).scope, "opus");
  assert.equal(JSON.stringify(start()).includes("scope"), false);
});

test("skipEvent without a reset has no window, scope or resetAt keys", () => {
  const e = skipEvent({ ...who, reason: "no-reset" }, NOW);
  assert.equal(e.type, "skip");
  assert.equal(e.reason, "no-reset");
  assert.equal(e.v, 1);
  assert.equal("window" in e, false);
  assert.equal("scope" in e, false);
  assert.equal("resetAt" in e, false);
});

test("skipEvent with a window carries window, scope and an ISO resetAt", () => {
  const e = skipEvent({ ...who, reason: "beyond-max-wait", window: "7d", scope: "opus", resetAt: RESET }, NOW);
  assert.equal(e.window, "7d");
  assert.equal(e.scope, "opus");
  assert.equal(e.resetAt, "2026-11-26T23:00:00.000Z");
});

test("endEvent cancelled carries its reason", () => {
  const e = end({ outcome: "cancelled", reason: "abort" });
  assert.equal(e.outcome, "cancelled");
  assert.equal(e.reason, "abort");
});

test("endEvent resumed has no reason key", () => {
  const e = end({ outcome: "resumed" });
  assert.equal(e.outcome, "resumed");
  assert.equal("reason" in e, false);
});

test("endEvent passes waitedMs and rearms through and stamps the given time", () => {
  const abortedAt = Date.parse("2026-11-26T21:30:00Z");
  const e = end({ outcome: "resumed" }, abortedAt);
  assert.equal(e.waitedMs, 7_200_000);
  assert.equal(e.rearms, 1);
  assert.equal(e.ts, "2026-11-26T21:30:00.000Z");
  assert.equal(e.resetAt, "2026-11-26T23:00:00.000Z");
});
