import { test } from "node:test";
import assert from "node:assert/strict";
import { appliesTo, binding, episodeKey, isExhausted, type Reading } from "../extensions/quota-wait/core/windows.ts";
import type { WindowId } from "../extensions/quota-wait/core/events.ts";
import { mulberry32 } from "./prng.ts";

const NOW = 1_000_000;
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-4-6";

const reading = (r: Partial<Reading> & { resetAt: number }): Reading => ({
  provider: "anthropic",
  window: "5h",
  observedAt: NOW,
  ...r,
});

test("episodeKey names provider, window and scope", () => {
  assert.equal(episodeKey({ provider: "anthropic", window: "5h" }), "anthropic|5h|");
  assert.equal(episodeKey({ provider: "anthropic", window: "7d", scope: "opus" }), "anthropic|7d|opus");
  assert.notEqual(
    episodeKey({ provider: "anthropic", window: "7d" }),
    episodeKey({ provider: "anthropic", window: "7d", scope: "opus" }),
  );
});

test("scope applies", () => {
  assert.equal(appliesTo("opus", OPUS), true);
  assert.equal(appliesTo("opus", "Claude-OPUS-5"), true);
  assert.equal(appliesTo("opus", SONNET), false);
  assert.equal(appliesTo(undefined, SONNET), true);
  assert.equal(appliesTo(undefined, "anything"), true);
});

test("the latest reset of the exhausted, applicable windows binds", () => {
  const rs = [
    reading({ window: "5h", status: "rejected", resetAt: NOW + 10 }),
    reading({ window: "7d", utilization: 1, resetAt: NOW + 30 }),
    reading({ window: "7d", scope: "opus", status: "rejected", resetAt: NOW + 20 }),
    reading({ window: "7d", scope: "sonnet", status: "rejected", resetAt: NOW + 99 }),
    reading({ window: "7d", utilization: 0.5, resetAt: NOW + 100 }),
  ];
  assert.equal(binding(rs, OPUS, NOW, 1)?.resetAt, NOW + 30);
  assert.equal(binding(rs.slice(0, 1), SONNET, NOW, 1)?.resetAt, NOW + 10);
  assert.equal(binding([rs[2]!], SONNET, NOW, 1), undefined);
});

test("a reset that is not in the future does not bind", () => {
  assert.equal(binding([reading({ status: "rejected", resetAt: NOW })], OPUS, NOW, 1), undefined);
  assert.equal(binding([reading({ status: "rejected", resetAt: NOW - 1 })], OPUS, NOW, 1), undefined);
  assert.equal(binding([reading({ status: "rejected", resetAt: NOW + 1 })], OPUS, NOW, 1)?.resetAt, NOW + 1);
});

test("the threshold: 0.99 binds at 0.99, not at 1", () => {
  const r = reading({ utilization: 0.99, resetAt: NOW + 5 });
  assert.equal(binding([r], OPUS, NOW, 0.99), r);
  assert.equal(binding([r], OPUS, NOW, 1), undefined);
  assert.equal(binding([reading({ utilization: 1, resetAt: NOW + 5 })], OPUS, NOW, 1)?.resetAt, NOW + 5);
});

test("a rejected status binds with or without a utilization; an unreported one never does", () => {
  assert.ok(binding([reading({ status: "rejected", resetAt: NOW + 5 })], OPUS, NOW, 1));
  assert.ok(binding([reading({ status: "rejected", utilization: 0.1, resetAt: NOW + 5 })], OPUS, NOW, 1));
  assert.equal(binding([reading({ status: "allowed", resetAt: NOW + 5 })], OPUS, NOW, 1), undefined);
  assert.equal(binding([reading({ resetAt: NOW + 5 })], OPUS, NOW, 0.99), undefined);
});

test("no readings bind nothing", () => {
  assert.equal(binding([], OPUS, NOW, 1), undefined);
});

test("latest reset binds (property)", () => {
  const windows: WindowId[] = ["5h", "7d"];
  const scopes = [undefined, "opus", "sonnet"];
  const utilizations = [undefined, 0, 0.5, 0.98, 0.99, 1];
  const statuses = [undefined, "allowed", "rejected"];
  const models = [OPUS, SONNET, "other-model"];
  for (let seed = 1; seed <= 500; seed++) {
    const rnd = mulberry32(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const rs = Array.from({ length: Math.floor(rnd() * 8) }, () =>
      reading({
        window: pick(windows),
        scope: pick(scopes),
        utilization: pick(utilizations),
        status: pick(statuses),
        resetAt: NOW + Math.floor((rnd() - 0.5) * 100),
      }),
    );
    const model = pick(models);
    const threshold = pick([0.99, 1]);
    const eligible = rs.filter(
      (r) =>
        (r.scope === undefined || model.includes(r.scope)) &&
        r.resetAt > NOW &&
        (r.status === "rejected" || (r.utilization ?? 0) >= threshold),
    );
    const got = binding(rs, model, NOW, threshold);
    if (eligible.length === 0) {
      assert.equal(got, undefined, `seed ${seed}`);
    } else {
      assert.ok(got !== undefined && eligible.includes(got), `seed ${seed}: not an eligible reading`);
      assert.equal(got.resetAt, Math.max(...eligible.map((r) => r.resetAt)), `seed ${seed}`);
    }
  }
});

test("isExhausted: rejected, or utilization at the threshold (one definition, L6)", () => {
  const r = (o: Partial<Reading>): Reading => ({ provider: "anthropic", window: "5h", resetAt: 1, observedAt: 0, ...o });
  assert.equal(isExhausted(r({ status: "rejected" }), 1), true);
  assert.equal(isExhausted(r({ status: "allowed", utilization: 1 }), 1), true);
  assert.equal(isExhausted(r({ status: "allowed", utilization: 0.99 }), 1), false);
  assert.equal(isExhausted(r({ utilization: 0.99 }), 0.99), true);
});
