// One pi session's side of quota-wait: it feeds the provider's responses to
// the process's runtime, holds a turn that failed on a used-up window until
// the window resets, and tells everyone about it (events, display). Every hook
// is registered at install and does nothing until session_start found
// quota-wait enabled. The hold in turn_end and the continuation in
// agent_before_settle adapt @tmustier/pi-session-hud 0.9.0's
// rate-limit-retry.ts (MIT, see NOTICE).
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ADAPTERS } from "../core/adapter.ts";
import { rateLimitLike } from "../core/classify.ts";
import { completeArgument, type ArgumentSlot } from "../core/completions.ts";
import { decide, type Evidence } from "../core/decide.ts";
import { CHANNEL, endEvent, skipEvent, startEvent, type CancelReason, type Mode, type QuotaWaitEvent, type SkipReason } from "../core/events.ts";
import { isChildSessionFile, openRecord, restartDecision, type BranchEntry, type RecordData } from "../core/restart.ts";
import type { Parsed, ProviderId, Settings } from "../core/settings.ts";
import { episodeKey, type Exhausted } from "../core/windows.ts";
import { describe, processDeps, runtime, settingsOnce, type ProcessDeps, type Runtime, type Wake } from "./process.ts";
import { appendClose, appendOpen } from "./record.ts";
import { showWait, type Shown } from "./ui.ts";

// An aborted hold ends as "abort" this long after its run settled, unless a
// shutdown (a quit: pi aborts before every teardown but a reload) or a user
// action comes first.
export const ABORT_GRACE_MS = 2000;

/** What a restart waiter sends at its release to resume the interrupted run. */
export const RESUME_MESSAGE = {
  customType: "quota-wait-resume",
  content: "Quota window reset; continuing the interrupted run.",
  display: true,
};

/** The command's one argument: an empty argument is the status report. */
const CANCEL = "cancel";

/** What pi's editor offers for the command's argument. */
const ARGUMENT_SLOTS: readonly ArgumentSlot[] = [{ value: CANCEL, description: "end every wait in this process" }];

export type SessionDeps = {
  process: ProcessDeps;
  /** default: settingsOnce */
  settings(d: ProcessDeps, warn: (m: string) => void): Parsed;
  /** default: runtime (it publishes the registry) */
  runtime(d: ProcessDeps, s: Settings): Runtime;
  stderr(line: string): void;
  newId(): string;
};

/** What index.ts installs with: the real process, settings once, the shared runtime. */
export const sessionDeps = (agentDir: string): SessionDeps => ({
  process: processDeps(agentDir),
  settings: settingsOnce,
  runtime,
  stderr: (line) => void process.stderr.write(`${line}\n`),
  newId: () => randomUUID(),
});

type Failure = { status: number; headers: Readonly<Record<string, string>>; at: number };

export type SessionState = {
  /** The turn's last provider error response, until the next turn starts. */
  lastFailure?: Failure;
  /** The failed entry a released hold resends through a continuation, if pi does not resend it itself; every later failed turn clears it. */
  pending?: { entryId: string };
  /** The wait this session is in. */
  current?: { waitId: string; mode: Mode };
  /** An aborted hold whose end waits to learn whether the abort was a quit (see ABORT_GRACE_MS); `record`: its open record. */
  deferred?: { end: EndFields; at: number; record?: string; timer?: unknown };
  /** A restart waiter about to join (on a macrotask after session_start), for the open record `record`. */
  restart?: { record: string; timer: unknown };
  /** Waits and skips of the current run (reset at agent_settled). */
  waitsThisRun: number;
  skipsThisRun: Set<SkipReason>;
  /** A hold of the current run was cancelled by the user (a model switch or the command): no more holds until it settles. */
  cancelledThisRun: boolean;
  /** The episode this session was last released from as its lead, until a success, a cancel or the end of the run: a re-fail rejoins at the head. */
  leadOf?: string;
};

type EndFields = Omit<Parameters<typeof endEvent>[0], "outcome" | "reason">;
type OpenData = Extract<RecordData, { op: "open" }>;

const STATES = new WeakMap<object, SessionState>();

/** The live state of the session installed on `pi` (for tests). */
export const stateOf = (pi: object): Readonly<SessionState> | undefined => STATES.get(pi);

type Active = { settings: Settings; rt: Runtime; sessionId: string; isChild: boolean };
type Who = { sessionId: string; provider: string; model: string };

export function install(pi: ExtensionAPI, deps: SessionDeps): void {
  const { clock } = deps.process;
  const st: SessionState = { waitsThisRun: 0, skipsThisRun: new Set(), cancelledThisRun: false };
  STATES.set(pi, st);
  let on: Active | undefined;

  const warnVia =
    (ctx: ExtensionContext) =>
    (m: string): void =>
      ctx.hasUI ? ctx.ui.notify(m, "warning") : deps.stderr(m);

  const configured = (a: Active, provider: string): provider is ProviderId =>
    (a.settings.providers as readonly string[]).includes(provider) && provider in ADAPTERS;

  pi.on("session_start", (e, ctx) => {
    const parsed = deps.settings(deps.process, warnVia(ctx));
    if (!parsed.ok || !parsed.settings.enabled) {
      on = undefined;
      return;
    }
    on = {
      settings: parsed.settings,
      rt: deps.runtime(deps.process, parsed.settings),
      sessionId: ctx.sessionManager.getSessionId(),
      isChild: isChildSessionFile(ctx.sessionManager.getSessionFile()),
    };
    restartCheck(on, ctx, e.reason);
  });

  pi.on("after_provider_response", (e, ctx) => {
    if (on === undefined) return;
    const at = clock.now();
    if (e.status >= 400) {
      st.lastFailure = { status: e.status, headers: e.headers, at };
      return;
    }
    const model = ctx.model;
    if (e.status < 200 || e.status >= 300 || model === undefined) return;
    if (configured(on, model.provider)) on.rt.observe(model.provider, ADAPTERS[model.provider].fromHeaders(e.headers, at).readings);
    on.rt.success(model.provider, model.id);
    st.leadOf = undefined;
  });

  pi.on("turn_start", () => {
    st.lastFailure = undefined;
  });

  // Every event goes to the session's bus first, then to the registry's subscribers.
  const emit = (a: Active, e: QuotaWaitEvent): void => {
    pi.events.emit(CHANNEL, e);
    a.rt.publish(e);
  };

  // The gate: a failed assistant turn of a configured provider, on a
  // subscription (OAuth), not aborted, that looks like a rate limit.
  pi.on("turn_end", async (e, ctx) => {
    const a = on;
    const msg = e.message;
    if (a === undefined || msg.role !== "assistant" || msg.stopReason !== "error") return;
    // The resend failed: only a release of this failure resends it again.
    st.pending = undefined;
    // The user cancelled a hold of this run: pi's own retries go on unheld, untold.
    if (st.cancelledThisRun) return;
    const { provider, model } = msg;
    const failure = st.lastFailure;
    const evidence = failure !== undefined && configured(a, provider) ? ADAPTERS[provider].fromHeaders(failure.headers, failure.at) : undefined;
    if (!rateLimitLike({ status: failure?.status, decisive: evidence?.decisive ?? false, text: msg.errorMessage })) return;
    if (!configured(a, provider)) return;
    const m = ctx.modelRegistry.find(provider, model) ?? ctx.model;
    if (m === undefined || !ctx.modelRegistry.isUsingOAuth(m) || ctx.signal?.aborted) return;

    const ev: Evidence = { failure: evidence, episode: a.rt.episodeFor(provider, model), lastKnown: a.rt.lastKnown(provider) };
    let d = decide(ev, provider, model, clock.now(), a.settings);
    if (d.kind === "probe") {
      const probed = await a.rt.probe(provider, failure?.at ?? clock.now(), () => ctx.modelRegistry.getApiKeyForProvider(provider));
      if (probed !== "failed") a.rt.observe(provider, probed);
      d = decide({ ...ev, probe: probed === "failed" ? { failed: true } : { readings: probed } }, provider, model, clock.now(), a.settings);
    }
    if (evidence !== undefined) a.rt.observe(provider, evidence.readings);
    const who = { sessionId: a.sessionId, provider, model };
    if (d.kind === "skip") return skip(a, who, d.reason, d.exhausted);
    if (d.kind !== "wait" || ctx.signal?.aborted) return;
    if (st.waitsThisRun >= a.settings.maxWaitsPerRun) return skip(a, who, "loop");
    st.waitsThisRun++;
    finalize("abort"); // the session went on after an abort: it was an Esc
    await wait(a, ctx, who, d.exhausted, { mode: "hold", entryId: e.messageEntryId });
  });

  // pi goes on with the failure; at most one skip per run and reason.
  function skip(a: Active, who: Who, reason: SkipReason, exhausted?: Exhausted): void {
    if (st.skipsThisRun.has(reason)) return;
    st.skipsThisRun.add(reason);
    const { window, scope, resetAt } = exhausted ?? {};
    emit(a, skipEvent({ ...who, reason, window, scope, resetAt }, clock.now()));
  }

  // An answer after the release: the run went on by itself.
  pi.on("message_end", (e) => {
    if (e.message.role === "assistant" && e.message.stopReason !== "error") st.pending = undefined;
  });

  // pi did not resend the released turn (a non-retryable text, retry off or
  // its retries spent): drop the failed entry from the context and go on, once.
  pi.on("agent_before_settle", (e) => {
    const p = st.pending;
    st.pending = undefined;
    if (on === undefined || p === undefined || e.outcome !== "error") return;
    return { entries: [...e.entries, { type: "context_edit", targetId: p.entryId, replacement: null }], continue: true };
  });

  // Records only for a top-level session that asked for them.
  const recording = (a: Active): boolean => a.settings.resumeAfterRestart && !a.isChild;

  // Waits in the runtime's queue until the coordinator releases this session:
  // a hold (a failed turn, in its run) or a restart waiter (an interrupted
  // hold found at session_start, outside any run). An abort (Esc, or the abort
  // before any teardown) resolves a hold at once; its end is deferred until
  // finalize tells which it was.
  async function wait(
    a: Active,
    ctx: ExtensionContext,
    who: Who,
    exhausted: Exhausted,
    w: { mode: "hold"; entryId: string } | { mode: "restart"; record: OpenData },
  ): Promise<void> {
    const signal = w.mode === "hold" ? ctx.signal : undefined;
    const waitId = deps.newId();
    const since = clock.now();
    const { window, scope, source } = exhausted;
    const key = episodeKey(exhausted);
    const head = st.leadOf === key;
    // The record this wait closes at its end: the one a restart resumes, or the
    // hold's own from its start. A re-arm appends it again with the new reset:
    // a restart reads the last one.
    let record = w.mode === "restart" ? w.record : undefined;
    let started = false;
    let shown: Shown | undefined;
    let abortAt: number | undefined;
    const onAbort = (): void => {
      abortAt = clock.now();
      a.rt.cancel(waitId, "abort");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // A failing display or record ends no wait. A top-level session says so
    // its own way; a child says nothing (its stderr is the parent's terminal).
    const report = (m: string): void => {
      if (a.isChild) return;
      try {
        warnVia(ctx)(m);
      } catch {
        // The display is what failed: nothing is left to tell it through.
      }
    };
    st.current = { waitId, mode: w.mode };
    const onWake = (wake: Wake): void => {
      const view = { provider: who.provider, window, resetAt: wake.resetAt, wakeAt: wake.wakeAt, now: clock.now(), mode: w.mode };
      if (started) {
        if (record !== undefined) appendOpen(pi, (record = { ...record, resetAt: iso(wake.resetAt) }));
        return shown?.update(view);
      }
      started = true;
      emit(a, startEvent({ ...who, waitId, window, scope, resetAt: wake.resetAt, wakeAt: wake.wakeAt, source, role: wake.role, mode: w.mode }, since));
      if (w.mode === "hold" && recording(a)) {
        const { provider, model } = who;
        const open: OpenData = { v: 1, op: "open", waitId, provider, model, window, ...(scope === undefined ? {} : { scope }), resetAt: iso(wake.resetAt), since: iso(since) };
        appendOpen(pi, open);
        record = open; // only a record that was written is closed
      }
      shown = showWait(ctx, a.isChild, view, deps.stderr);
    };
    const release = await a.rt.join({ ...who, waitId, mode: w.mode, exhausted, head }, (wake) => {
      try {
        onWake(wake);
      } catch (err) {
        report(`quota-wait: a wait's display or record failed: ${describe(err)}`);
      }
    });
    signal?.removeEventListener("abort", onAbort);
    st.current = undefined;
    try {
      shown?.clear(release.outcome);
    } catch (err) {
      // A stale display ends no wait: the end and the resume still follow.
      report(`quota-wait: a wait's display failed: ${describe(err)}`);
    }
    const at = abortAt ?? clock.now();
    const { role, rearms, resetAt } = release;
    const end: EndFields = { ...who, waitId, window, scope, resetAt, rearms, role, mode: w.mode, waitedMs: at - since };
    // Only a lead's release keeps the head, for the rest of its run; a cancel gives it up.
    st.leadOf = release.outcome === "resumed" && role === "lead" ? key : undefined;
    if (release.outcome === "resumed") resumed(a, end, record?.waitId, at, w);
    else if (release.reason === "abort") st.deferred = { end, at, record: record?.waitId };
    else {
      if (w.mode === "hold" && (release.reason === "command" || release.reason === "model-switch")) st.cancelledThisRun = true;
      if (record !== undefined && release.reason !== "shutdown") appendClose(pi, record.waitId);
      emit(a, endEvent({ ...end, outcome: "cancelled", reason: release.reason }, at));
    }
  }

  // A released wait: close its record, tell, and go on. A hold returns into
  // its run (pi resends the turn, or the continuation does); a restart waiter
  // has no run and starts one with a message.
  function resumed(a: Active, end: EndFields, record: string | undefined, at: number, w: { mode: "hold"; entryId: string } | { mode: "restart" }): void {
    if (record !== undefined) appendClose(pi, record);
    emit(a, endEvent({ ...end, outcome: "resumed" }, at));
    if (w.mode === "hold") st.pending = { entryId: w.entryId };
    else pi.sendMessage(RESUME_MESSAGE, { triggerTurn: true });
  }

  // At session_start: an open record on the branch is a hold that a quit or
  // a crash interrupted. Its waiter joins on a macrotask, once every
  // extension's session_start (a subscriber's too) has run; a reset already
  // past resumes there at once.
  function restartCheck(a: Active, ctx: ExtensionContext, reason: string): void {
    const now = clock.now();
    const record = openRecord(ctx.sessionManager.getBranch() as readonly BranchEntry[], now);
    const { resumeAfterRestart, marginMs } = a.settings;
    const d = restartDecision({ record, isChild: a.isChild, resumeAfterRestart, reason, now, marginMs });
    if (d.kind === "none" || record === undefined) return;
    const who = { sessionId: a.sessionId, provider: record.provider, model: record.model };
    const timer = clock.setTimeout(() => {
      st.restart = undefined;
      if (d.kind === "wait") return void wait(a, ctx, who, d.exhausted, { mode: "restart", record });
      const at = clock.now();
      const { window, scope } = record;
      const resetAt = Date.parse(record.resetAt);
      const fields = { ...who, waitId: deps.newId(), window, scope, resetAt, role: "lead" as const, mode: "restart" as const };
      emit(a, startEvent({ ...fields, wakeAt: at, source: "restart-record" }, at));
      st.leadOf = episodeKey({ provider: record.provider, window, scope });
      resumed(a, { ...fields, rearms: 0, waitedMs: 0 }, record.waitId, at, { mode: "restart" });
    }, 0);
    st.restart = { record: record.waitId, timer };
  }

  // The restart waiter has not joined yet: a user action closes its record, a shutdown keeps it.
  function dropRestart(close: boolean): void {
    const r = st.restart;
    if (r === undefined) return;
    st.restart = undefined;
    clock.clearTimeout(r.timer);
    if (close) appendClose(pi, r.record);
  }

  // A user action before a restart waiter's release: the user moved on.
  function supersede(): void {
    dropRestart(true);
    if (st.current?.mode === "restart") cancelCurrent("superseded");
  }

  // The deferred end of an aborted hold, once: "shutdown" for a quit, "abort" for an Esc.
  function finalize(reason: "abort" | "shutdown"): void {
    const d = st.deferred;
    if (d === undefined || on === undefined) return;
    st.deferred = undefined;
    if (d.timer !== undefined) clock.clearTimeout(d.timer);
    if (reason !== "shutdown" && d.record !== undefined) appendClose(pi, d.record);
    emit(on, endEvent({ ...d.end, outcome: "cancelled", reason }, d.at));
  }

  const cancelCurrent = (reason: CancelReason): void => {
    if (on !== undefined && st.current !== undefined) on.rt.cancel(st.current.waitId, reason);
  };

  pi.on("agent_settled", () => {
    st.waitsThisRun = 0;
    st.skipsThisRun.clear();
    st.cancelledThisRun = false;
    st.leadOf = undefined;
    const d = st.deferred;
    if (d !== undefined && d.timer === undefined) d.timer = clock.setTimeout(() => finalize("abort"), ABORT_GRACE_MS);
  });

  // A user action after an abort: it was an Esc. One before a restart
  // waiter's release supersedes it.
  pi.on("input", () => {
    finalize("abort");
    supersede();
  });
  pi.on("before_agent_start", () => {
    finalize("abort");
    supersede();
  });

  pi.on("model_select", () => {
    finalize("abort");
    dropRestart(true);
    cancelCurrent("model-switch");
  });

  // A warm cache is worth nothing while the window is used up: no request can
  // use it before the reset.
  pi.on("cache_warming_decision", (_e, ctx) => {
    if (on === undefined) return;
    const provider = ctx.model?.provider;
    if (st.current !== undefined || (provider !== undefined && on.rt.armed(provider))) return { action: "stop" as const };
  });

  pi.registerCommand("quota-wait", {
    description: "Show the waits for a provider's quota window; 'cancel' ends them all",
    getArgumentCompletions: (prefix: string) => completeArgument(prefix, ARGUMENT_SLOTS),
    handler: async (args, ctx) => {
      const say = (m: string): void => ctx.ui.notify(m, "info");
      if (on === undefined) return say("quota-wait: off (enable it in quota-wait/settings.json of the agent dir)");
      if (args.trim() === CANCEL) {
        const count = on.rt.cancelAll("command");
        return say(`quota-wait: cancelled ${count} wait${count === 1 ? "" : "s"}`);
      }
      say(statusReport(on.rt));
    },
  });

  // pi refuses to reload during a run, so it never aborts for a reload: an
  // abort before one was an Esc.
  pi.on("session_shutdown", (e) => {
    finalize(e.reason === "reload" ? "abort" : "shutdown");
    dropRestart(false);
    cancelCurrent("shutdown");
  });
}

const iso = (ms: number): string => new Date(ms).toISOString();
const scoped = (x: { window: string; scope?: string }): string => (x.scope === undefined ? x.window : `${x.window} ${x.scope}`);

// The process's waits and its armed episodes, one line each.
function statusReport(rt: Runtime): string {
  const waits = rt.registry.waits().map((w) => `  ${w.sessionId} ${w.provider} ${scoped(w)} reset ${w.resetAt} wake ${w.wakeAt} ${w.role} ${w.mode}`);
  const armed = rt
    .episodes()
    .filter((ep) => ep.phase !== "open")
    .map((ep) => `  ${ep.exhausted.provider} ${scoped(ep.exhausted)} ${ep.phase === "armed" ? "armed" : "armed (lead out)"} reset ${iso(ep.exhausted.resetAt)} wake ${iso(ep.wakeAt)}, ${ep.queue.length} queued`);
  if (waits.length === 0 && armed.length === 0) return "quota-wait: nothing waiting";
  return [`quota-wait: ${waits.length} wait${waits.length === 1 ? "" : "s"}`, ...waits, ...(armed.length > 0 ? ["episodes:", ...armed] : [])].join("\n");
}
