import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, parseSettings } from "../extensions/quota-wait/core/settings.ts";

const DEFAULTS_TABLE = {
  enabled: false,
  providers: ["anthropic"],
  maxWaitMs: 21_600_000,
  marginMs: 5000,
  jitterMs: [1000, 30_000],
  staggerMs: 1000,
  leadTimeoutMs: 90_000,
  maxWaitsPerRun: 3,
  usageProbe: false,
  resumeAfterRestart: false,
};

test("defaults: a missing file and an empty table are the documented defaults", () => {
  assert.deepEqual(parseSettings(undefined), { ok: true, settings: DEFAULTS_TABLE });
  assert.deepEqual(parseSettings({}), { ok: true, settings: DEFAULTS_TABLE });
  assert.deepEqual(DEFAULTS, DEFAULTS_TABLE);
});

test("enabled alone differs from the defaults only in enabled", () => {
  assert.deepEqual(parseSettings({ enabled: true }), { ok: true, settings: { ...DEFAULTS_TABLE, enabled: true } });
});

test("maxWaitMs up to 7 days is accepted", () => {
  assert.equal(parseSettings({ maxWaitMs: 604_800_000 }).ok, true);
});

test("every key takes its value", () => {
  const all = {
    enabled: true,
    providers: ["anthropic"],
    maxWaitMs: 60_000,
    marginMs: 0,
    jitterMs: [0, 0],
    staggerMs: 0,
    leadTimeoutMs: 1,
    maxWaitsPerRun: 9,
    usageProbe: true,
    resumeAfterRestart: true,
  };
  assert.deepEqual(parseSettings(all), { ok: true, settings: all });
});

test("settings are frozen: sessions of one process share them", () => {
  const parsed = parseSettings({ providers: ["anthropic"], jitterMs: [1, 2] });
  assert.ok(parsed.ok);
  assert.ok(Object.isFrozen(parsed.settings));
  assert.ok(Object.isFrozen(parsed.settings.providers));
  assert.ok(Object.isFrozen(parsed.settings.jitterMs));
  assert.ok(Object.isFrozen(DEFAULTS) && Object.isFrozen(DEFAULTS.providers) && Object.isFrozen(DEFAULTS.jitterMs));
});

test("the input is not kept: later changes to it do not reach the settings", () => {
  const raw = { jitterMs: [1, 2] };
  const parsed = parseSettings(raw);
  raw.jitterMs[0] = 99;
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.settings.jitterMs, [1, 2]);
});

const INVALID: readonly (readonly [unknown, string])[] = [
  ["x", "settings"],
  [[], "settings"],
  [null, "settings"],
  [{ maxWait: 1 }, "maxWait"],
  [{ maxWaitMs: 0 }, "maxWaitMs"],
  [{ maxWaitMs: 604_800_001 }, "maxWaitMs"],
  [{ maxWaitMs: 8.64e15 }, "maxWaitMs"],
  [{ maxWaitMs: 1.5 }, "maxWaitMs"],
  [{ maxWaitMs: "60000" }, "maxWaitMs"],
  [{ maxWaitMs: Number.NaN }, "maxWaitMs"],
  [{ maxWaitMs: Number.POSITIVE_INFINITY }, "maxWaitMs"],
  [{ leadTimeoutMs: 0 }, "leadTimeoutMs"],
  [{ maxWaitsPerRun: 0 }, "maxWaitsPerRun"],
  [{ marginMs: -1 }, "marginMs"],
  [{ staggerMs: -1 }, "staggerMs"],
  [{ jitterMs: [5, 1] }, "jitterMs"],
  [{ jitterMs: [1] }, "jitterMs"],
  [{ jitterMs: [1, 2, 3] }, "jitterMs"],
  [{ jitterMs: [-1, 5] }, "jitterMs"],
  [{ jitterMs: [1.5, 3] }, "jitterMs"],
  [{ jitterMs: "1,2" }, "jitterMs"],
  [{ jitterMs: [0, 300_001] }, "jitterMs"],
  [{ providers: [] }, "providers"],
  [{ providers: ["openai-codex"] }, "providers"],
  [{ providers: "anthropic" }, "providers"],
  [{ usageProbe: "yes" }, "usageProbe"],
  [{ resumeAfterRestart: "no" }, "resumeAfterRestart"],
  [{ enabled: 1 }, "enabled"],
  [{ enabled: null }, "enabled"],
];

test("invalid settings table: each is refused with a reason that names the key", () => {
  for (const [raw, key] of INVALID) {
    const parsed = parseSettings(raw);
    assert.equal(parsed.ok, false, `accepted ${JSON.stringify(raw)}`);
    if (!parsed.ok) assert.ok(parsed.reason.includes(key), `reason "${parsed.reason}" does not name ${key}`);
  }
});

test("jitterMs up to 5 minutes is accepted", () => {
  assert.equal(parseSettings({ jitterMs: [300_000, 300_000] }).ok, true);
});
