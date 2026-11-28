import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ADAPTERS } from "../extensions/quota-wait/core/adapter.ts";
import { fromHeaders, anthropic } from "../extensions/quota-wait/core/adapters/anthropic.ts";
import { PROVIDERS } from "../extensions/quota-wait/core/settings.ts";
import { mulberry32 } from "./prng.ts";

const P = "anthropic-ratelimit-unified-";
const live: Record<string, string> = JSON.parse(readFileSync(new URL("./fixtures/anthropic-429-5h.json", import.meta.url), "utf8"));
const AT = Date.parse("2026-11-26T20:59:28Z");
const FIVE_H_RESET = Date.parse("2026-11-26T23:00:00Z");
const SEVEN_D_RESET = 1_796_068_800_000;

test("live fixture: the 5h window is rejected, the 7d window allowed", () => {
  const e = fromHeaders(live, AT);
  assert.equal(e.decisive, true);
  assert.deepEqual(e.readings, [
    { provider: "anthropic", window: "5h", status: "rejected", utilization: 1, resetAt: FIVE_H_RESET, observedAt: AT },
    { provider: "anthropic", window: "7d", status: "allowed", utilization: 0.47, resetAt: SEVEN_D_RESET, observedAt: AT },
  ]);
});

test("claim only: a rejected status with no per-window reading names the claimed window", () => {
  const e = fromHeaders(
    { [`${P}status`]: "rejected", [`${P}representative-claim`]: "seven_day_opus", [`${P}reset`]: "1796068800" },
    AT,
  );
  assert.equal(e.decisive, true);
  assert.deepEqual(e.readings, [
    { provider: "anthropic", window: "7d", scope: "opus", status: "rejected", resetAt: SEVEN_D_RESET, observedAt: AT },
  ]);
});

test("claim only: the claims five_hour and seven_day carry no scope", () => {
  const rejected = (claim: string) =>
    fromHeaders({ [`${P}status`]: "rejected", [`${P}representative-claim`]: claim, [`${P}reset`]: "100" }, 0).readings;
  assert.deepEqual(rejected("five_hour").map((r) => [r.window, r.scope]), [["5h", undefined]]);
  assert.deepEqual(rejected("seven_day").map((r) => [r.window, r.scope]), [["7d", undefined]]);
  assert.equal("scope" in rejected("seven_day")[0]!, false);
});

test("claim only: an unknown claim yields no reading; the failure is decisive and rejected", () => {
  const e = fromHeaders({ [`${P}status`]: "rejected", [`${P}representative-claim`]: "weekly", [`${P}reset`]: "100" }, 0);
  assert.deepEqual(e, { decisive: true, rejected: true, readings: [] });
});

test("a rejected window without its own reset takes the unified reset, then retry-after (R12)", () => {
  const unified = fromHeaders({ [`${P}status`]: "rejected", [`${P}5h-status`]: "rejected", [`${P}reset`]: "1795734000" }, AT);
  assert.deepEqual(unified.readings, [{ provider: "anthropic", window: "5h", status: "rejected", resetAt: 1_795_734_000_000, observedAt: AT }]);
  const retry = fromHeaders({ [`${P}5h-status`]: "rejected", "retry-after": "120" }, 0);
  assert.deepEqual(retry.readings, [{ provider: "anthropic", window: "5h", status: "rejected", resetAt: 120_000, observedAt: 0 }]);
});

test("an allowed window without its own reset borrows no reset", () => {
  assert.deepEqual(fromHeaders({ [`${P}5h-status`]: "allowed", [`${P}reset`]: "100" }, 0).readings, []);
});

test("retry-after fallback: no resets, rejected claim five_hour", () => {
  const e = fromHeaders({ [`${P}status`]: "rejected", [`${P}representative-claim`]: "five_hour", "retry-after": "120" }, 0);
  assert.deepEqual(e.readings, [{ provider: "anthropic", window: "5h", status: "rejected", resetAt: 120_000, observedAt: 0 }]);
});

test("a rejected window already in the readings adds nothing from the claim", () => {
  const e = fromHeaders(
    {
      [`${P}status`]: "rejected",
      [`${P}representative-claim`]: "seven_day",
      [`${P}reset`]: "999",
      [`${P}5h-status`]: "rejected",
      [`${P}5h-reset`]: "100",
    },
    0,
  );
  assert.deepEqual(e.readings.map((r) => r.window), ["5h"]);
  const full = fromHeaders(
    { [`${P}status`]: "rejected", [`${P}representative-claim`]: "seven_day", [`${P}reset`]: "999", [`${P}5h-utilization`]: "1", [`${P}5h-reset`]: "100" },
    0,
  );
  assert.deepEqual(full.readings.map((r) => r.window), ["5h"]);
});

test("allowed everywhere: readings carry no rejection", () => {
  const e = fromHeaders({ [`${P}status`]: "allowed", [`${P}5h-status`]: "allowed", [`${P}5h-utilization`]: "0.99", [`${P}5h-reset`]: "100" }, 0);
  assert.equal(e.decisive, true);
  assert.deepEqual(e.readings.map((r) => [r.window, r.status, r.utilization]), [["5h", "allowed", 0.99]]);
});

test("no unified headers: not decisive, no readings", () => {
  assert.deepEqual(fromHeaders({ "content-type": "application/json", "retry-after": "5" }, 0), { decisive: false, readings: [] });
  assert.deepEqual(fromHeaders({}, 0), { decisive: false, readings: [] });
});

test("malformed headers yield no reading", () => {
  const h = (extra: Record<string, string>) => fromHeaders({ [`${P}5h-status`]: "rejected", ...extra }, 0);
  for (const bad of ["abc", "", "  ", "NaN", "Infinity", "1e999", "0x10", "0b11", "0o7", "1_000"]) {
    assert.deepEqual(h({ [`${P}5h-reset`]: bad }).readings, [], `reset ${JSON.stringify(bad)}`);
  }
  const e = h({ [`${P}5h-reset`]: "100", [`${P}5h-utilization`]: "lots" });
  assert.equal(e.readings.length, 1);
  assert.equal("utilization" in e.readings[0]!, false);
});

test("header names are read whatever their case (L4)", () => {
  const upper = fromHeaders(
    { "Anthropic-Ratelimit-Unified-Status": "rejected", "Anthropic-Ratelimit-Unified-5h-Status": "rejected", "Anthropic-Ratelimit-Unified-5h-Reset": "1795734000" },
    AT,
  );
  assert.deepEqual(upper, {
    decisive: true,
    rejected: true,
    readings: [{ provider: "anthropic", window: "5h", status: "rejected", resetAt: 1_795_734_000_000, observedAt: AT }],
  });
});

test("malformed headers, 200 seeded sets: every reading has finite numbers", () => {
  const garbage = ["abc", "", " ", "NaN", "Infinity", "-Infinity", "1e999", "0x10", "1795734000", "0.5", "1", "-1", "1.0", "100000000000000000000"];
  const words = ["rejected", "allowed", "five_hour", "seven_day", "seven_day_opus", "seven_day_", "weird", ""];
  const keys = ["status", "5h-status", "5h-utilization", "5h-reset", "7d-status", "7d-utilization", "7d-reset", "representative-claim", "reset"];
  for (let seed = 1; seed <= 200; seed++) {
    const rnd = mulberry32(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const headers: Record<string, string> = {};
    for (const k of keys) if (rnd() < 0.7) headers[P + k] = pick(rnd() < 0.5 ? garbage : words);
    if (rnd() < 0.5) headers["retry-after"] = pick(garbage);
    const at = Math.floor(rnd() * 2e12);
    const e = fromHeaders(headers, at);
    assert.equal(e.decisive, Object.keys(headers).some((k) => k.startsWith(P)), `seed ${seed}`);
    for (const r of e.readings) {
      assert.ok(Number.isFinite(new Date(r.resetAt).getTime()), `seed ${seed}: resetAt ${r.resetAt} is no time`);
      assert.ok(r.utilization === undefined || Number.isFinite(r.utilization), `seed ${seed}: utilization`);
      assert.equal(r.observedAt, at);
    }
  }
});

test("the adapter seam: one adapter per provider id, the Anthropic one reads its headers", () => {
  assert.deepEqual(Object.keys(ADAPTERS).sort(), [...PROVIDERS].sort());
  assert.equal(ADAPTERS.anthropic, anthropic);
  assert.equal(anthropic.provider, "anthropic");
  assert.deepEqual(anthropic.fromHeaders(live, AT), fromHeaders(live, AT));
});

test("a claim with an allowed or missing overall status is no rejection", () => {
  const claim = { [`${P}representative-claim`]: "five_hour", [`${P}reset`]: "100" };
  assert.deepEqual(fromHeaders({ [`${P}status`]: "allowed", ...claim }, 0), { decisive: true, readings: [] });
  assert.deepEqual(fromHeaders({ ...claim }, 0), { decisive: true, readings: [] });
});
