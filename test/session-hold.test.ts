import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { QuotaWaitEvent } from "../extensions/quota-wait/core/events.ts";
import { DEFAULTS } from "../extensions/quota-wait/core/settings.ts";
import { START } from "./fake-clock.ts";
import type { Model } from "./fake-pi.ts";
import { events, failTurn, kit, MODEL, open, RESET, settled, type Failure } from "./session-kit.ts";

const iso = (ms: number): string => new Date(ms).toISOString();

test("missing settings: no hold", async () => {
  const k = kit({}, { settings: () => ({ ok: true, settings: DEFAULTS }) });
  const s = await open(k);
  await s.fire("after_provider_response", { status: 200, headers: {} });
  const { turn } = await failTurn(s);
  assert.equal(await settled(turn), true);
  assert.deepEqual(events(s), []);
  assert.deepEqual(k.successes, []);
  assert.deepEqual(k.rt.lastKnown("anthropic"), []);
  assert.deepEqual(k.rt.registry.waits(), []);
});

const NO_HOLD: [string, { oauth?: boolean; failure: Failure }][] = [
  ["API-key session", { oauth: false, failure: {} }],
  ["provider openai", { failure: { provider: "openai", model: "gpt-5" } }],
  ["400 prompt is too long", { failure: { status: 400, headers: {}, text: "400 prompt is too long: 210000 tokens > 200000 maximum" } }],
  ["billing text without headers", { failure: { headers: {}, text: "Your credit balance is too low to access the Anthropic API." } }],
];

for (const [name, row] of NO_HOLD) {
  test(`gate table: ${name} ⇒ no hold`, async () => {
    const k = kit();
    const s = await open(k, row.oauth === undefined ? {} : { oauth: row.oauth });
    const { turn } = await failTurn(s, row.failure);
    assert.equal(await settled(turn), true);
    assert.deepEqual(events(s), []);
    assert.deepEqual(k.rt.registry.waits(), []);
  });
}

test("gate table: 429 with decisive rejected headers and a retry-delay text ⇒ hold", async () => {
  const k = kit();
  const s = await open(k);
  const { turn } = await failTurn(s, { text: "Server requested 900s retry delay" });
  assert.equal(await settled(turn), false);
  assert.deepEqual(
    events(s).map((e) => e.type),
    ["start"],
  );
  assert.equal(k.rt.registry.waits().length, 1);
});

test("gate: an aborted run ⇒ no hold", async () => {
  const k = kit();
  const s = await open(k);
  s.abort();
  const { turn } = await failTurn(s);
  assert.equal(await settled(turn), true);
  assert.deepEqual(events(s), []);
});

test("virtual model: the failed message's provider and model decide", async () => {
  const k = kit();
  const s = await open(k, { model: { provider: "router", id: "auto" } });
  const { turn } = await failTurn(s);
  assert.equal(await settled(turn), false);
  const [start] = events(s);
  assert.equal(start?.type, "start");
  assert.equal(start?.provider, "anthropic");
  assert.equal(start?.model, MODEL);
});

// The OAuth question goes to the failed message's model, or, if the registry
// does not know it, to the session's.
const SESSION_MODEL = { provider: "anthropic", id: "claude-session" };
const apiKeySession = (m: Model): boolean => m.id !== SESSION_MODEL.id;
const FALLBACK: [string, { known: Model[]; model: Model | undefined; oauth?: (m: Model) => boolean; holds: boolean }][] = [
  ["a known model, an API-key session model ⇒ hold", { known: [{ provider: "anthropic", id: MODEL }], model: SESSION_MODEL, oauth: apiKeySession, holds: true }],
  ["an unknown model, an OAuth session model ⇒ hold", { known: [], model: SESSION_MODEL, holds: true }],
  ["an unknown model, an API-key session model ⇒ no hold", { known: [], model: SESSION_MODEL, oauth: apiKeySession, holds: false }],
  ["an unknown model, no session model ⇒ no hold", { known: [], model: undefined, holds: false }],
];

for (const [name, row] of FALLBACK) {
  test(`OAuth question: ${name}`, async () => {
    const k = kit();
    const s = await open(k, { known: row.known, ...(row.oauth === undefined ? {} : { oauth: row.oauth }) });
    s.ctx.model = row.model;
    const { turn } = await failTurn(s);
    assert.equal(await settled(turn), !row.holds);
    assert.deepEqual(
      events(s).map((e) => [e.type, e.model]),
      row.holds ? [["start", MODEL]] : [],
    );
  });
}

test("hold until release", async () => {
  const k = kit();
  const s = await open(k);
  const { turn } = await failTurn(s);
  assert.deepEqual(events(s), [
    {
      v: 1,
      ts: iso(START),
      type: "start",
      sessionId: "s1",
      provider: "anthropic",
      model: MODEL,
      waitId: "w1",
      window: "5h",
      resetAt: iso(RESET),
      wakeAt: iso(RESET),
      source: "failure-headers",
      role: "lead",
      mode: "hold",
    },
  ]);
  await k.clock.advance(RESET - START - 1);
  assert.equal(await settled(turn), false);
  await k.clock.advance(1);
  assert.equal(await settled(turn), true);
  assert.deepEqual(events(s)[1], {
    v: 1,
    ts: iso(RESET),
    type: "end",
    sessionId: "s1",
    provider: "anthropic",
    model: MODEL,
    waitId: "w1",
    window: "5h",
    resetAt: iso(RESET),
    waitedMs: RESET - START,
    rearms: 0,
    role: "lead",
    mode: "hold",
    outcome: "resumed",
  });
  assert.deepEqual(k.rt.registry.waits(), []);
});

test("bus and subscriber: the same events, bus first", async () => {
  const k = kit();
  const s = await open(k);
  const onBusFirst: boolean[] = [];
  k.rt.registry.subscribe((e) => onBusFirst.push(events(s).includes(e)));
  const { turn } = await failTurn(s);
  await k.clock.advance(RESET - START);
  await turn;
  assert.deepEqual(
    events(s).map((e) => e.type),
    ["start", "end"],
  );
  assert.deepEqual(k.published, events(s));
  assert.deepEqual(onBusFirst, [true, true]);
});

test("subscriber is process-wide", async () => {
  const k = kit();
  const s1 = await open(k, { sessionId: "s1" });
  const s2 = await open(k, { sessionId: "s2" });
  await failTurn(s1);
  await failTurn(s2);
  const sessions = (es: QuotaWaitEvent[]) => es.map((e) => `${e.type}:${e.sessionId}`);
  assert.deepEqual(sessions(k.published), ["start:s1", "start:s2"]);
  assert.deepEqual(sessions(events(s1)), ["start:s1"]);
  assert.deepEqual(sessions(events(s2)), ["start:s2"]);
});

test("probe off: a header-less 429 never asks the usage endpoint", async () => {
  const k = kit({ usageProbe: false });
  const s = await open(k);
  const { turn } = await failTurn(s, { headers: {} });
  assert.equal(await settled(turn), true);
  assert.deepEqual(k.fetches, []);
  assert.deepEqual(k.rt.registry.waits(), []);
});

test("probe on: a header-less 429 asks once", async () => {
  const k = kit({ usageProbe: true });
  const s = await open(k);
  const { turn } = await failTurn(s, { headers: {} });
  await turn;
  assert.equal(k.fetches.length, 1);
  assert.deepEqual(k.rt.registry.waits(), []);
});

test("agent dir untouched by a hold and its resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-wait-agent-"));
  try {
    writeFileSync(join(dir, "settings.json"), "{}");
    const k = kit({}, { agentDir: dir });
    const before = readdirSync(dir, { recursive: true });
    const s = await open(k);
    const { turn } = await failTurn(s);
    await k.clock.advance(RESET - START);
    await turn;
    await s.dispose();
    assert.equal(events(s).length, 2);
    assert.deepEqual(readdirSync(dir, { recursive: true }), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
