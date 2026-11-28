// Shared setup for the session tests: one runtime on a fake clock, sessions
// installed on it, and a failed turn the way pi delivers one (the provider's
// response, then turn_end with the failed assistant message).
import { readFileSync } from "node:fs";
import { CHANNEL, type QuotaWaitEvent } from "../extensions/quota-wait/core/events.ts";
import { DEFAULTS, type Settings } from "../extensions/quota-wait/core/settings.ts";
import { createRuntime, type ProcessDeps, type Runtime } from "../extensions/quota-wait/shell/process.ts";
import { install, type SessionDeps } from "../extensions/quota-wait/shell/session.ts";
import { fakeClock, settle } from "./fake-clock.ts";
import { fakeSession, type FakeSession, type SessionOpts } from "./fake-pi.ts";

export const HEADERS: Record<string, string> = JSON.parse(
  readFileSync(new URL("./fixtures/anthropic-429-5h.json", import.meta.url), "utf8"),
);
/** The fixture's 5h reset. */
export const RESET = 1795734000 * 1000;
export const MODEL = "claude-opus-5-5";

export type Kit = ReturnType<typeof kit>;

export function kit(over: Partial<Settings> = {}, o: { seed?: number; settings?: SessionDeps["settings"]; agentDir?: string } = {}) {
  const clock = fakeClock(o.seed ?? 1);
  const settings: Settings = { ...DEFAULTS, enabled: true, marginMs: 0, jitterMs: [0, 0], ...over };
  const fetches: unknown[] = [];
  const process: ProcessDeps = {
    clock,
    agentDir: o.agentDir ?? "/nonexistent",
    fetch: (async (...args: unknown[]) => {
      fetches.push(args);
      throw new Error("offline");
    }) as typeof fetch,
    readFile: () => undefined,
  };
  const base = createRuntime(process, settings);
  const successes: [string, string][] = [];
  const rt: Runtime = {
    ...base,
    success(provider, model) {
      successes.push([provider, model]);
      base.success(provider, model);
    },
  };
  const published: QuotaWaitEvent[] = [];
  /** The clock's time when each published event arrived. */
  const publishedAt: number[] = [];
  rt.registry.subscribe((e) => {
    published.push(e);
    publishedAt.push(clock.now());
  });
  const stderr: string[] = [];
  let n = 0;
  const deps: SessionDeps = {
    process,
    settings: o.settings ?? (() => ({ ok: true, settings })),
    runtime: () => rt,
    stderr: (l) => void stderr.push(l),
    newId: () => `w${++n}`,
  };
  return { clock, settings, rt, deps, fetches, successes, published, publishedAt, stderr };
}

/** A session installed on the kit's runtime, its session_start fired. */
export async function open(k: Kit, o: Partial<SessionOpts> = {}, reason = "startup"): Promise<FakeSession> {
  const s = fakeSession({ sessionId: "s1", model: { provider: "anthropic", id: MODEL }, ...o });
  install(s.pi, k.deps);
  await s.fire("session_start", { reason });
  return s;
}

export type Failure = {
  status?: number;
  headers?: Record<string, string>;
  text?: string;
  provider?: string;
  model?: string;
  entryId?: string;
};

/**
 * One failed turn: turn_start, the provider's error response, then turn_end
 * with the failed message. The turn_end handlers are not awaited: a hold
 * keeps them pending.
 */
export async function failTurn(s: FakeSession, f: Failure = {}): Promise<{ turn: Promise<unknown[]> }> {
  await s.fire("turn_start", {});
  await s.fire("after_provider_response", { status: f.status ?? 429, headers: f.headers ?? HEADERS });
  const message = {
    role: "assistant",
    provider: f.provider ?? "anthropic",
    model: f.model ?? MODEL,
    stopReason: "error",
    errorMessage: f.text ?? `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit."}}`,
  };
  const turn = s.fire("turn_end", { message, messageEntryId: f.entryId ?? "e-failed", entries: [], toolResults: [], toolResultEntryIds: [] });
  await settle();
  return { turn };
}

export const events = (s: FakeSession): QuotaWaitEvent[] =>
  s.bus.emitted.filter(([c]) => c === CHANNEL).map(([, e]) => e as QuotaWaitEvent);

/** Whether a promise has settled, after the queued work ran. */
export async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await settle();
  return done;
}
