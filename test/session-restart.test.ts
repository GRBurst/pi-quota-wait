// Surviving a restart: with resumeAfterRestart, a top-level hold leaves an
// open record in the session; a session that starts again on that branch
// waits out the rest of the window and resumes once with a marked message.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaWaitEvent } from "../extensions/quota-wait/core/events.ts";
import type { BranchEntry } from "../extensions/quota-wait/core/restart.ts";
import { ABORT_GRACE_MS } from "../extensions/quota-wait/shell/session.ts";
import { settle, START } from "./fake-clock.ts";
import type { FakeSession } from "./fake-pi.ts";
import { events, failTurn, HEADERS, kit, MODEL, open, RESET, settled, type Kit } from "./session-kit.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;
const secs = (ms: number): string => String(ms / 1000);
/** The fixture with its 5h window rejected until `resetMs`. */
const fiveHour = (resetMs: number): Record<string, string> => ({
  ...HEADERS,
  "anthropic-ratelimit-unified-5h-reset": secs(resetMs),
  "anthropic-ratelimit-unified-reset": secs(resetMs),
});
const RECORD = "quota-wait-record";

/** The conversation up to the failed turn, as pi has written it when turn_end fires. */
const failedConversation = (): BranchEntry[] => [
  { type: "message", message: { role: "user" } },
  { type: "message", message: { role: "assistant", stopReason: "error" } },
];
const records = (s: FakeSession) => s.branch.filter((e) => e.customType === RECORD).map((e) => e.data as { op: string; waitId: string });
const ops = (s: FakeSession): string[] => records(s).map((r) => r.op);
const brief = (e: QuotaWaitEvent) =>
  e.type === "start"
    ? { type: e.type, mode: e.mode, source: e.source }
    : e.type === "end"
      ? { type: e.type, mode: e.mode, outcome: e.outcome, ...(e.outcome === "cancelled" ? { reason: e.reason } : {}) }
      : { type: e.type };
const RESUME = [
  { customType: "quota-wait-resume", content: "Quota window reset; continuing the interrupted run.", display: true },
  { triggerTurn: true },
];

// A top-level hold with the flag, started at START.
async function holding(k: Kit, o: Parameters<typeof open>[1] = {}) {
  const s = await open(k, { branch: failedConversation(), ...o });
  const { turn } = await failTurn(s);
  return { s, turn };
}

test("record lifecycle: the hold's start appends an open record after the failed assistant entry", async () => {
  const k = kit({ resumeAfterRestart: true });
  const { s } = await holding(k);
  assert.equal(s.branch.length, 3);
  assert.deepEqual(s.branch[2], {
    type: "custom",
    customType: RECORD,
    data: { v: 1, op: "open", waitId: "w1", provider: "anthropic", model: MODEL, window: "5h", resetAt: iso(RESET), since: iso(START) },
  });
  await s.dispose();
});

test("record lifecycle: every end but a shutdown closes the record", async () => {
  const causes: [string, (k: Kit, s: FakeSession) => Promise<void>][] = [
    [
      "esc then input",
      async (_k, s) => {
        s.abort();
        await settle();
        await s.fire("input", { text: "x", source: "interactive" });
      },
    ],
    [
      "esc then silence",
      async (k, s) => {
        s.abort();
        await settle();
        await s.fire("agent_settled", { aborted: true });
        await k.clock.advance(ABORT_GRACE_MS);
      },
    ],
    [
      "model switch",
      async (_k, s) => {
        await s.fire("model_select", { model: {}, previousModel: {}, source: "set" });
      },
    ],
    ["command", async (_k, s) => s.command("quota-wait", "cancel")],
    ["resumed", async (k) => k.clock.advance(RESET - START)],
  ];
  for (const [name, cause] of causes) {
    const k = kit({ resumeAfterRestart: true });
    const { s } = await holding(k);
    await cause(k, s);
    await settle();
    assert.deepEqual(ops(s), ["open", "close"], name);
    assert.deepEqual(records(s)[1], { v: 1, op: "close", waitId: "w1" }, name);
    assert.equal(events(s).filter((e) => e.type === "end").length, 1, name);
    await s.dispose();
  }
});

test("record lifecycle: a quit during the hold leaves the record open", async () => {
  const k = kit({ resumeAfterRestart: true });
  const { s } = await holding(k);
  await s.dispose("quit");
  assert.deepEqual(ops(s), ["open"]);
  assert.deepEqual(brief(events(s).at(-1)!), { type: "end", mode: "hold", outcome: "cancelled", reason: "shutdown" });
});

test("record lifecycle: no entry for a child or without the flag", async () => {
  for (const [over, o] of [
    [{ resumeAfterRestart: true }, { sessionFile: "/h/u/.pi/agent/sessions/x/subagents/p/c.jsonl" }],
    [{ resumeAfterRestart: false }, {}],
  ] as const) {
    const k = kit(over);
    const { s } = await holding(k, o);
    await k.clock.advance(RESET - START);
    await s.dispose();
    assert.deepEqual(ops(s), []);
    assert.deepEqual(
      events(s).map((e) => e.type),
      ["start", "end"],
    );
  }
});

/** The branch a quit left behind: the failed turn and its open record. */
async function quitDuringHold(k: Kit): Promise<BranchEntry[]> {
  const { s } = await holding(k);
  await s.dispose("quit");
  return [...s.branch];
}

test("restart resumes once", async () => {
  const k = kit({ resumeAfterRestart: true });
  const branch = await quitDuringHold(k);
  const s = await open(k, { sessionId: "s2", branch });
  assert.deepEqual(events(s), [], "nothing before the macrotask");
  await k.clock.advance(0);
  assert.deepEqual(events(s).map(brief), [{ type: "start", mode: "restart", source: "restart-record" }]);
  assert.deepEqual(s.sent, []);
  await k.clock.advance(RESET - START);
  assert.deepEqual(events(s).map(brief), [
    { type: "start", mode: "restart", source: "restart-record" },
    { type: "end", mode: "restart", outcome: "resumed" },
  ]);
  assert.deepEqual(ops(s), ["open", "close"]);
  assert.equal(records(s)[1]?.waitId, records(s)[0]?.waitId, "closes the record it resumed");
  assert.deepEqual(s.sent, [RESUME]);
  await s.fire("before_agent_start", { prompt: "", systemPrompt: "" });
  await settle();
  assert.equal(events(s).length, 2, "the resumed turn's before_agent_start cancels nothing");
  assert.deepEqual(s.sent, [RESUME]);
  await s.dispose();
});

test("restart: close, then end, then the message", async () => {
  const k = kit({ resumeAfterRestart: true });
  const branch = await quitDuringHold(k);
  const s = await open(k, { sessionId: "s2", branch });
  const seen: string[] = [];
  const append = s.pi.appendEntry.bind(s.pi);
  const send = s.pi.sendMessage.bind(s.pi);
  Object.assign(s.pi, {
    appendEntry: (t: string, d: unknown) => (seen.push(`entry ${(d as { op: string }).op}`), append(t, d)),
    sendMessage: (m: never, o: never) => (seen.push("message"), send(m, o)),
  });
  s.pi.events.on("quota-wait:v1", (e) => void seen.push(`event ${(e as QuotaWaitEvent).type}`));
  await k.clock.advance(RESET - START);
  assert.deepEqual(seen, ["event start", "entry close", "event end", "message"]);
  await s.dispose();
});

test("reload re-joins", async () => {
  const k = kit({ resumeAfterRestart: true });
  const branch = await quitDuringHold(k);
  const s = await open(k, { sessionId: "s2", branch });
  await k.clock.advance(0);
  await s.dispose("reload");
  assert.deepEqual(events(s).map(brief), [
    { type: "start", mode: "restart", source: "restart-record" },
    { type: "end", mode: "restart", outcome: "cancelled", reason: "shutdown" },
  ]);
  assert.deepEqual(ops(s), ["open"], "the record stays open");
  const again = await open(k, { sessionId: "s2", branch: s.branch }, "reload");
  await k.clock.advance(0);
  assert.deepEqual(events(again).map(brief), [{ type: "start", mode: "restart", source: "restart-record" }]);
  await again.dispose();
});

test("superseded: input before the release", async () => {
  const k = kit({ resumeAfterRestart: true });
  const branch = await quitDuringHold(k);
  const s = await open(k, { sessionId: "s2", branch });
  await k.clock.advance(1000);
  await s.fire("input", { text: "something else", source: "interactive" });
  await settle();
  assert.deepEqual(events(s).map(brief), [
    { type: "start", mode: "restart", source: "restart-record" },
    { type: "end", mode: "restart", outcome: "cancelled", reason: "superseded" },
  ]);
  assert.deepEqual(ops(s), ["open", "close"]);
  await k.clock.advance(RESET - START);
  assert.deepEqual(s.sent, []);
  assert.deepEqual(k.rt.registry.waits(), []);
  await s.dispose();
});

test("past reset resumes now: on the macrotask", async () => {
  const k = kit({ resumeAfterRestart: true });
  const branch = await quitDuringHold(k);
  await k.clock.advance(RESET - START + 60_000);
  const s = await open(k, { sessionId: "s2", branch });
  assert.deepEqual(s.sent, []);
  await k.clock.advance(0);
  assert.deepEqual(s.sent, [RESUME]);
  assert.deepEqual(ops(s), ["open", "close"]);
  assert.deepEqual(events(s).map(brief), [
    { type: "start", mode: "restart", source: "restart-record" },
    { type: "end", mode: "restart", outcome: "resumed" },
  ]);
  await s.dispose();
});

test("flag off ignores record", async () => {
  const branch = await quitDuringHold(kit({ resumeAfterRestart: true }));
  const k = kit({ resumeAfterRestart: false });
  const s = await open(k, { sessionId: "s2", branch });
  await k.clock.advance(RESET - START);
  assert.deepEqual(events(s), []);
  assert.deepEqual(s.sent, []);
  await s.dispose();
});

/** A session of a fresh process on `branch`: it resumes at `reset`, not before. */
async function resumesAt(branch: BranchEntry[], reset: number): Promise<void> {
  const k = kit({ resumeAfterRestart: true });
  const s = await open(k, { sessionId: "s3", branch });
  await k.clock.advance(reset - START - 1);
  assert.deepEqual(s.sent, [], "not before the reset");
  await k.clock.advance(1);
  assert.deepEqual(s.sent, [RESUME]);
  await s.dispose();
}

// Another session fails with a later reset (`RESET + HOUR`): the episode re-arms.
async function rearm(k: Kit): Promise<FakeSession> {
  const other = await open(k, { sessionId: "s9" });
  await failTurn(other, { headers: fiveHour(RESET + HOUR) });
  return other;
}

test("rearm: a hold's record takes the new reset, a restart resumes at it", async () => {
  const k = kit({ resumeAfterRestart: true });
  const { s } = await holding(k);
  const other = await rearm(k);
  assert.deepEqual(records(s).at(-1), { v: 1, op: "open", waitId: "w1", provider: "anthropic", model: MODEL, window: "5h", resetAt: iso(RESET + HOUR), since: iso(START) });
  assert.deepEqual(ops(s), ["open", "open"]);
  await s.dispose("quit");
  await other.dispose("quit");
  await resumesAt([...s.branch], RESET + HOUR);
});

test("rearm: a restart waiter's record takes the new reset", async () => {
  const branch = await quitDuringHold(kit({ resumeAfterRestart: true }));
  const k = kit({ resumeAfterRestart: true });
  const s = await open(k, { sessionId: "s2", branch });
  await k.clock.advance(0);
  const other = await rearm(k);
  assert.deepEqual(records(s).at(-1), { v: 1, op: "open", waitId: "w1", provider: "anthropic", model: MODEL, window: "5h", resetAt: iso(RESET + HOUR), since: iso(START) });
  await s.dispose("quit");
  await other.dispose("quit");
  await resumesAt([...s.branch], RESET + HOUR);
});

test("esc then reload never resumes", async () => {
  const k = kit({ resumeAfterRestart: true });
  const { s, turn } = await holding(k);
  s.abort();
  await settled(turn);
  await s.fire("agent_settled", { aborted: true });
  await s.fire("session_shutdown", { reason: "reload" });
  assert.deepEqual(ops(s), ["open", "close"]);
  const again = await open(k, { sessionId: "s1", branch: s.branch }, "reload");
  await k.clock.advance(RESET - START);
  assert.deepEqual(events(again), []);
  assert.deepEqual(again.sent, []);
  await again.dispose();
});

test("esc never resumes", async () => {
  const k = kit({ resumeAfterRestart: true });
  const { s, turn } = await holding(k);
  s.abort();
  await settled(turn);
  await s.fire("input", { text: "x", source: "interactive" });
  await s.dispose();
  const again = await open(k, { sessionId: "s2", branch: s.branch });
  await k.clock.advance(RESET - START);
  assert.deepEqual(events(again), []);
  assert.deepEqual(again.sent, []);
  await again.dispose();
});

test("a cancelled restart waiter leaves the next run's holds alone", async () => {
  const causes: [string, (k: Kit, s: FakeSession) => Promise<unknown>][] = [
    ["command", async (k) => k.rt.cancelAll("command")],
    ["model switch", (_k, s) => s.fire("model_select", { model: { provider: "anthropic", id: "x" }, source: "set" })],
  ];
  for (const [name, cancel] of causes) {
    const branch = await quitDuringHold(kit({ resumeAfterRestart: true }));
    const k = kit({ resumeAfterRestart: true });
    const s = await open(k, { sessionId: "s2", branch });
    await k.clock.advance(0);
    await cancel(k, s);
    const { turn } = await failTurn(s);
    assert.equal(await settled(turn), false, `${name}: the next run's failure holds`);
    assert.deepEqual(
      events(s).map(brief).at(-1),
      { type: "start", mode: "hold", source: "failure-headers" },
      name,
    );
    await s.dispose();
  }
});
