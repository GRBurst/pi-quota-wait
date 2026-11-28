// Surviving a restart (opt-in, top-level sessions): a hold leaves a record in
// the session; when the session starts again with a failed turn and an open
// record, it waits out the rest of the window and resumes once. Pure: the
// branch and the clock come in as values.
import type { WindowId } from "./events.ts";
import type { Exhausted } from "./windows.ts";

export const RECORD_TYPE = "quota-wait-record";

export type RecordData =
  | {
      v: 1;
      op: "open";
      waitId: string;
      provider: string;
      model: string;
      window: WindowId;
      scope?: string;
      resetAt: string;
      since: string;
    }
  | { v: 1; op: "close"; waitId: string };

type OpenRecord = Extract<RecordData, { op: "open" }>;

// The part of a session entry this module reads (pi's SessionEntry, structurally).
export type BranchEntry = {
  type: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; stopReason?: string };
};

const MAX_RECORD_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const START_REASONS: readonly string[] = ["startup", "resume", "reload"];

// An entry that is part of the conversation: what a restart may not resume over.
export const isConversation = (e: BranchEntry): boolean =>
  e.type === "custom_message" || (e.type === "message" && e.message?.role !== "system");

const isString = (v: unknown): v is string => typeof v === "string";

// Nothing for data that is no record of ours: such an entry is ignored.
function parseRecord(data: unknown): RecordData | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const d = data as Record<string, unknown>;
  if (d.v !== 1 || !isString(d.waitId)) return undefined;
  if (d.op === "close") return { v: 1, op: "close", waitId: d.waitId };
  if (d.op !== "open") return undefined;
  const { provider, model, window, scope, resetAt, since } = d;
  const valid =
    isString(provider) &&
    isString(model) &&
    (window === "5h" || window === "7d") &&
    (scope === undefined || isString(scope)) &&
    isString(resetAt) &&
    !Number.isNaN(Date.parse(resetAt)) &&
    isString(since);
  if (!valid) return undefined;
  return { v: 1, op: "open", waitId: d.waitId, provider, model, window, ...(scope === undefined ? {} : { scope }), resetAt, since };
}

const recordOf = (e: BranchEntry): RecordData | undefined =>
  e.type === "custom" && e.customType === RECORD_TYPE ? parseRecord(e.data) : undefined;

// The record to resume from: the last one is an open, nothing of the
// conversation came after it, the turn before it failed, and its window is
// not stale.
export function openRecord(entries: readonly BranchEntry[], now: number): OpenRecord | undefined {
  const at = entries.findLastIndex((e) => recordOf(e) !== undefined);
  const last = at < 0 ? undefined : recordOf(entries[at]!);
  if (last?.op !== "open") return undefined;
  if (entries.slice(at + 1).some(isConversation)) return undefined;
  const before = entries.slice(0, at).findLast(isConversation);
  const failed = before?.type === "message" && before.message?.role === "assistant" && before.message.stopReason === "error";
  return failed && Date.parse(last.resetAt) >= now - MAX_RECORD_AGE_MS ? last : undefined;
}

// The actor keeps its children's sessions under .../subagents/<parent>/<child file>.
export const isChildSessionFile = (file: string | undefined): boolean =>
  file !== undefined && /[\\/]subagents[\\/][^\\/]+[\\/][^\\/]+$/.test(file);

export type RestartDecision = { kind: "none" } | { kind: "resume-now" } | { kind: "wait"; exhausted: Exhausted };

// At session start: nothing, resume at once (the window has reset), or wait for it.
export function restartDecision(i: {
  record?: OpenRecord;
  isChild: boolean;
  resumeAfterRestart: boolean;
  reason: string;
  now: number;
  marginMs: number;
}): RestartDecision {
  const { record } = i;
  if (record === undefined || !i.resumeAfterRestart || i.isChild || !START_REASONS.includes(i.reason)) return { kind: "none" };
  const resetAt = Date.parse(record.resetAt);
  if (resetAt + i.marginMs <= i.now) return { kind: "resume-now" };
  const { provider, window, scope } = record;
  return { kind: "wait", exhausted: { provider, window, ...(scope === undefined ? {} : { scope }), resetAt, source: "restart-record" } };
}
