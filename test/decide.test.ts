import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type Decision, type Evidence } from "../extensions/quota-wait/core/decide.ts";
import { fromHeaders } from "../extensions/quota-wait/core/adapters/anthropic.ts";
import type { Source } from "../extensions/quota-wait/core/events.ts";
import type { Exhausted, Reading } from "../extensions/quota-wait/core/windows.ts";
import { mulberry32 } from "./prng.ts";

const NOW = 1_000_000_000;
const MODEL = "claude-opus-5-5";
const SETTINGS = { maxWaitMs: 6 * 3_600_000, marginMs: 5000, usageProbe: false };
const PROBING = { ...SETTINGS, usageProbe: true };

const reading = (r: Partial<Reading> & { resetAt: number }): Reading => ({
  provider: "anthropic",
  window: "5h",
  observedAt: NOW,
  ...r,
});

// One exhausted reset per source, so that the winner is told by its resetAt.
const RESET: Record<Source, number> = {
  "failure-headers": NOW + 1000,
  episode: NOW + 2000,
  "last-known": NOW + 3000,
  "usage-probe": NOW + 4000,
  "restart-record": 0,
};
const evidenceOf = (source: Exclude<Source, "restart-record">): Evidence => {
  const resetAt = RESET[source];
  switch (source) {
    case "failure-headers":
      return { lastKnown: [], failure: { decisive: true, readings: [reading({ status: "rejected", resetAt })] } };
    case "episode":
      return { lastKnown: [], episode: { provider: "anthropic", window: "5h", resetAt, source: "failure-headers" } };
    case "last-known":
      return { lastKnown: [reading({ utilization: 0.99, resetAt })] };
    case "usage-probe":
      return { lastKnown: [], probe: { readings: [reading({ utilization: 1, resetAt })] } };
  }
};
const merge = (...parts: Evidence[]): Evidence =>
  parts.reduceRight<Evidence>((acc, p) => ({ ...acc, ...p, lastKnown: [...acc.lastKnown, ...p.lastKnown] }), { lastKnown: [] });

const waitOf = (d: Decision): Exhausted => {
  assert.equal(d.kind, "wait", JSON.stringify(d));
  return (d as Extract<Decision, { kind: "wait" }>).exhausted;
};

test("evidence order table: a source wins exactly when the earlier ones are silent", () => {
  const order = ["failure-headers", "episode", "last-known", "usage-probe"] as const;
  order.forEach((winner, k) => {
    const later = order.slice(k);
    const ev = merge(...later.map(evidenceOf));
    const got = waitOf(decide(ev, "anthropic", MODEL, NOW, PROBING));
    assert.equal(got.source, winner);
    assert.equal(got.resetAt, RESET[winner]);
  });
});

test("a rejected unified status that no window times is skip no-reset, not not-ours", () => {
  const ev: Evidence = { lastKnown: [], failure: { decisive: true, rejected: true, readings: [] } };
  assert.deepEqual(decide(ev, "anthropic", MODEL, NOW, SETTINGS), { kind: "skip", reason: "no-reset" });
});

test("a decisive failure with no reading is silent only when it carries no unified headers", () => {
  const ev: Evidence = { ...evidenceOf("episode"), failure: { decisive: false, readings: [] } };
  assert.equal(waitOf(decide(ev, "anthropic", MODEL, NOW, SETTINGS)).source, "episode");
});

test("the wait names provider, window and scope, and omits an absent scope", () => {
  const scoped = reading({ window: "7d", scope: "opus", status: "rejected", resetAt: NOW + 60_000 });
  const got = waitOf(decide({ lastKnown: [], failure: { decisive: true, readings: [scoped] } }, "anthropic", MODEL, NOW, SETTINGS));
  assert.deepEqual(got, { provider: "anthropic", window: "7d", scope: "opus", resetAt: NOW + 60_000, source: "failure-headers" });
  const plain = waitOf(decide(evidenceOf("failure-headers"), "anthropic", MODEL, NOW, SETTINGS));
  assert.equal("scope" in plain, false);
});

test("past episode is no evidence", () => {
  const episode: Exhausted = { provider: "anthropic", window: "5h", resetAt: NOW, source: "failure-headers" };
  assert.deepEqual(decide({ lastKnown: [], episode }, "anthropic", MODEL, NOW, SETTINGS), { kind: "skip", reason: "no-reset" });
});

test("allowed headers are not ours, whatever else is known", () => {
  const failure = { decisive: true, readings: [reading({ status: "allowed", utilization: 0.4, resetAt: NOW + 1000 })] };
  const ev: Evidence = { lastKnown: [reading({ utilization: 0.99, resetAt: NOW + 3000 })], failure };
  assert.deepEqual(decide(ev, "anthropic", MODEL, NOW, PROBING), { kind: "not-ours" });
  assert.deepEqual(decide({ lastKnown: [], failure: { decisive: true, readings: [] } }, "anthropic", MODEL, NOW, SETTINGS), { kind: "not-ours" });
});

test("past reset is not ours", () => {
  const failure = { decisive: true, readings: [reading({ status: "rejected", resetAt: NOW - 1 })] };
  assert.deepEqual(decide({ lastKnown: [], failure }, "anthropic", MODEL, NOW, SETTINGS), { kind: "not-ours" });
});

test("a scoped rejection of another family is not ours", () => {
  const failure = { decisive: true, readings: [reading({ window: "7d", scope: "sonnet", status: "rejected", resetAt: NOW + 1000 })] };
  assert.deepEqual(decide({ lastKnown: [], failure }, "anthropic", MODEL, NOW, SETTINGS), { kind: "not-ours" });
});

test("readings of another provider are no evidence", () => {
  const other = reading({ utilization: 1, resetAt: NOW + 1000 });
  const ev: Evidence = { lastKnown: [{ ...other, provider: "elsewhere" }] };
  assert.deepEqual(decide(ev, "anthropic", MODEL, NOW, SETTINGS), { kind: "skip", reason: "no-reset" });
});

test("probe requested, refused or failed", () => {
  const half: Evidence = { lastKnown: [reading({ utilization: 0.5, resetAt: NOW + 1000 })] };
  assert.deepEqual(decide(half, "anthropic", MODEL, NOW, PROBING), { kind: "probe" });
  assert.deepEqual(decide(half, "anthropic", MODEL, NOW, SETTINGS), { kind: "skip", reason: "no-reset" });
  assert.deepEqual(decide({ ...half, probe: { failed: true } }, "anthropic", MODEL, NOW, PROBING), { kind: "skip", reason: "no-reset" });
  const calm = { ...half, probe: { readings: [reading({ utilization: 0.5, resetAt: NOW + 1000 })] } };
  assert.deepEqual(decide(calm, "anthropic", MODEL, NOW, PROBING), { kind: "not-ours" });
});

const failureAt = (resetAt: number): Evidence => ({
  lastKnown: [],
  failure: { decisive: true, readings: [reading({ status: "rejected", resetAt })] },
});

test("max wait (property): wait exactly when resetAt + margin - now fits", () => {
  for (let seed = 1; seed <= 500; seed++) {
    const rnd = mulberry32(seed);
    const resetAt = NOW + 1 + Math.floor(rnd() * 20 * 3_600_000);
    const marginMs = Math.floor(rnd() * 60_000);
    const maxWaitMs = 1 + Math.floor(rnd() * 12 * 3_600_000);
    const d = decide(failureAt(resetAt), "anthropic", MODEL, NOW, { maxWaitMs, marginMs, usageProbe: false });
    const fits = resetAt + marginMs - NOW <= maxWaitMs;
    assert.equal(d.kind, fits ? "wait" : "skip", `seed ${seed}`);
    if (d.kind === "skip") assert.deepEqual([d.reason, d.exhausted?.resetAt], ["beyond-max-wait", resetAt], `seed ${seed}`);
  }
});

test("max wait: the boundary waits, one millisecond more does not", () => {
  const ev = evidenceOf("failure-headers");
  const exact = RESET["failure-headers"] + SETTINGS.marginMs - NOW;
  assert.equal(decide(ev, "anthropic", MODEL, NOW, { ...SETTINGS, maxWaitMs: exact }).kind, "wait");
  assert.equal(decide(ev, "anthropic", MODEL, NOW, { ...SETTINGS, maxWaitMs: exact - 1 }).kind, "skip");
});

test("live 7d hit: a weekly reset days ahead is beyond the maximum wait", () => {
  const resetAt = NOW + (3 * 24 + 6) * 3_600_000;
  const headers = {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "seven_day",
    "anthropic-ratelimit-unified-reset": String(resetAt / 1000),
  };
  const failure = fromHeaders(headers, NOW);
  const d = decide({ lastKnown: [], failure }, "anthropic", MODEL, NOW, SETTINGS);
  assert.deepEqual(d, {
    kind: "skip",
    reason: "beyond-max-wait",
    exhausted: { provider: "anthropic", window: "7d", resetAt, source: "failure-headers" },
  });
});
