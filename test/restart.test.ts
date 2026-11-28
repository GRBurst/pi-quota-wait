import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RECORD_TYPE,
  isChildSessionFile,
  isConversation,
  openRecord,
  restartDecision,
  type BranchEntry,
  type RecordData,
} from "../extensions/quota-wait/core/restart.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const DAY = 86_400_000;
const RESET = new Date(NOW + 3_600_000).toISOString();

type Open = Extract<RecordData, { op: "open" }>;
const OPEN: Open = {
  v: 1,
  op: "open",
  waitId: "qw-1",
  provider: "anthropic",
  model: "claude-opus-5-5",
  window: "5h",
  resetAt: RESET,
  since: new Date(NOW).toISOString(),
};

const user: BranchEntry = { type: "message", message: { role: "user" } };
const failed: BranchEntry = { type: "message", message: { role: "assistant", stopReason: "error" } };
const answered: BranchEntry = { type: "message", message: { role: "assistant", stopReason: "stop" } };
const record = (data: unknown): BranchEntry => ({ type: "custom", customType: RECORD_TYPE, data });
const open = (o: Partial<Open> = {}): BranchEntry => record({ ...OPEN, ...o });
const close: BranchEntry = record({ v: 1, op: "close", waitId: "qw-1" });
const BASE: BranchEntry[] = [user, failed, open()];

const IGNORED: readonly (readonly [string, BranchEntry])[] = [
  ["another extension's custom entry", { type: "custom", customType: "other-ext", data: { v: 1 } }],
  ["usage", { type: "usage" }],
  ["context_edit", { type: "context_edit" }],
  ["label", { type: "label" }],
  ["a system message", { type: "message", message: { role: "system" } }],
];

test("open record table: the base branch holds one", () => {
  assert.deepEqual(openRecord(BASE, NOW), OPEN);
});

test("open record table: what ends or voids a record", () => {
  const none: readonly (readonly [string, BranchEntry[]])[] = [
    ["close after open", [...BASE, close]],
    ["a user message after the open", [...BASE, user]],
    ["a custom_message after the open", [...BASE, { type: "custom_message" }]],
    ["an assistant message after the open", [...BASE, answered]],
    ["the failed assistant is an answer", [user, answered, open()]],
    ["the failed assistant was aborted, not failed", [user, { type: "message", message: { role: "assistant", stopReason: "aborted" } }, open()]],
    ["the last conversation entry before it is the user's", [user, open()]],
    ["no conversation entry before it", [open()]],
    ["no entries", []],
    ["no record at all", [user, failed]],
    ["the reset is 7 d and 1 ms old", [user, failed, open({ resetAt: new Date(NOW - 7 * DAY - 1).toISOString() })]],
  ];
  for (const [name, entries] of none) assert.equal(openRecord(entries, NOW), undefined, name);
});

test("open record table: the reset may be 7 d old, not older", () => {
  const oldest = new Date(NOW - 7 * DAY).toISOString();
  assert.deepEqual(openRecord([user, failed, open({ resetAt: oldest })], NOW)?.resetAt, oldest);
});

test("open record table: entries that are no conversation are ignored, after the open and before it", () => {
  for (const [name, entry] of IGNORED) {
    assert.deepEqual(openRecord([...BASE, entry], NOW), OPEN, `${name} after`);
    assert.deepEqual(openRecord([user, failed, entry, open()], NOW), OPEN, `${name} between`);
  }
});

test("open record table: the last valid record decides", () => {
  assert.deepEqual(openRecord([user, failed, close, open()], NOW), OPEN, "open after close");
  assert.deepEqual(openRecord([user, failed, open({ waitId: "old" }), open()], NOW)?.waitId, "qw-1", "the later open");
  assert.equal(openRecord([user, failed, open(), close, open({ waitId: "x" }), close], NOW), undefined);
});

test("open record table: an invalid record is ignored, it neither closes nor opens", () => {
  assert.deepEqual(openRecord([...BASE, record({ v: 2, op: "close", waitId: "qw-1" })], NOW), OPEN);
  assert.deepEqual(openRecord([...BASE, record(undefined)], NOW), OPEN);
  assert.deepEqual(openRecord([...BASE, record("close")], NOW), OPEN);
  assert.equal(openRecord([user, failed, record({ ...OPEN, v: 2 })], NOW), undefined);
  for (const bad of [{ waitId: 1 }, { window: "1d" }, { resetAt: "soon" }, { provider: undefined }, { model: undefined }, { since: undefined }, { scope: 3 }, { op: "reopen" }]) {
    assert.equal(openRecord([user, failed, record({ ...OPEN, ...bad })], NOW), undefined, JSON.stringify(bad));
  }
});

test("open record: an optional scope is kept", () => {
  assert.equal(openRecord([user, failed, open({ window: "7d", scope: "opus" })], NOW)?.scope, "opus");
});

test("isConversation: custom messages and non-system messages", () => {
  assert.equal(isConversation({ type: "custom_message" }), true);
  for (const role of ["user", "assistant", "toolResult"]) assert.equal(isConversation({ type: "message", message: { role } }), true, role);
  assert.equal(isConversation({ type: "message", message: { role: "system" } }), false);
  assert.equal(isConversation({ type: "custom", customType: RECORD_TYPE }), false);
  assert.equal(isConversation({ type: "usage" }), false);
});

test("isChildSessionFile: a session file two levels below subagents", () => {
  assert.equal(isChildSessionFile("/h/u/.pi/agent/sessions/x/subagents/p/c.jsonl"), true);
  assert.equal(isChildSessionFile("C:\\u\\sessions\\x\\subagents\\p\\c.jsonl"), true);
  assert.equal(isChildSessionFile("/h/u/.pi/agent/sessions/x/s.jsonl"), false);
  assert.equal(isChildSessionFile("/h/u/sessions/x/subagents/p"), false);
  assert.equal(isChildSessionFile("/h/u/sessions/x/subagents/p/c/d.jsonl"), false);
  assert.equal(isChildSessionFile(undefined), false);
});

test("restart rule table: only a record, the flag, a top-level session and a start reason count", () => {
  const base = { now: NOW, marginMs: 5000 };
  for (const record of [undefined, OPEN]) {
    for (const resumeAfterRestart of [false, true]) {
      for (const isChild of [false, true]) {
        for (const reason of ["startup", "resume", "reload", "new", "fork"]) {
          const got = restartDecision({ ...base, record, resumeAfterRestart, isChild, reason });
          const counts = record !== undefined && resumeAfterRestart && !isChild && ["startup", "resume", "reload"].includes(reason);
          const name = JSON.stringify({ record: record !== undefined, resumeAfterRestart, isChild, reason });
          assert.equal(got.kind !== "none", counts, name);
        }
      }
    }
  }
});

test("restart rule: a reset in the past or within the margin resumes at once, else waits", () => {
  const decide = (resetAt: number) =>
    restartDecision({ now: NOW, marginMs: 5000, record: { ...OPEN, resetAt: new Date(resetAt).toISOString() }, resumeAfterRestart: true, isChild: false, reason: "startup" });
  assert.deepEqual(decide(NOW - DAY), { kind: "resume-now" });
  assert.deepEqual(decide(NOW - 5000), { kind: "resume-now" }, "reset + margin == now");
  const later = decide(NOW - 4999);
  assert.deepEqual(later, {
    kind: "wait",
    exhausted: { provider: "anthropic", window: "5h", resetAt: NOW - 4999, source: "restart-record" },
  });
  assert.equal(decide(NOW + 60_000).kind, "wait");
});

test("restart rule: the wait names the record's scope, and omits an absent one", () => {
  const input = { now: NOW, marginMs: 5000, resumeAfterRestart: true, isChild: false, reason: "resume" };
  const scoped = restartDecision({ ...input, record: { ...OPEN, window: "7d", scope: "opus" } });
  assert.deepEqual(scoped.kind === "wait" && scoped.exhausted, {
    provider: "anthropic",
    window: "7d",
    scope: "opus",
    resetAt: Date.parse(RESET),
    source: "restart-record",
  });
  const plain = restartDecision({ ...input, record: OPEN });
  assert.equal(plain.kind === "wait" && "scope" in plain.exhausted, false);
});
