// A stand-in for one pi session as an extension sees it: records the hooks,
// the event bus, the UI calls, the custom entries and messages, and fires
// events the way pi does (each hook's handlers in turn, awaited). Mirrors
// pi-economics' token-meter test/fake-pi.ts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompletionItem } from "../extensions/quota-wait/core/completions.ts";
import type { BranchEntry } from "../extensions/quota-wait/core/restart.ts";

type Handler = (e: any, ctx: any) => unknown;
type Command = {
  description?: string;
  /** What pi's editor offers for the command's argument; pi's own type has it optional. */
  getArgumentCompletions?(prefix: string): CompletionItem[] | null;
  handler(args: string, ctx: any): Promise<void>;
};

export type Model = { provider: string; id: string };
export type SessionOpts = {
  sessionId: string;
  sessionFile?: string;
  model: Model;
  /** isUsingOAuth's answer, for every model or by model; default true */
  oauth?: boolean | ((m: Model) => boolean);
  /** The models the registry finds; default every model */
  known?: Model[];
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  branch?: BranchEntry[];
};

export function fakeSession(o: SessionOpts) {
  const handlers = new Map<string, Handler[]>();
  const listeners = new Map<string, Array<(d: unknown) => void>>();
  const commands = new Map<string, Command>();
  const emitted: [string, any][] = [];
  const calls: [string, ...any[]][] = [];
  const sent: [any, any][] = [];
  const branch: BranchEntry[] = o.branch ?? [];
  const order: string[] = [];
  const inFlight = new Set<Promise<unknown>>();
  let run = new AbortController();

  const record =
    (method: string) =>
    (...args: unknown[]): void =>
      void calls.push([method, ...args]);
  const ctx = {
    mode: o.mode ?? "tui",
    hasUI: o.hasUI ?? true,
    model: o.model as Model | undefined,
    ui: {
      notify: record("notify"),
      setStatus: record("setStatus"),
      setWidget: record("setWidget"),
      setWorkingIndicator: record("setWorkingIndicator"),
    },
    get signal(): AbortSignal {
      return run.signal;
    },
    sessionManager: {
      getSessionId: () => o.sessionId,
      getSessionFile: () => o.sessionFile,
      getBranch: () => branch,
    },
    modelRegistry: {
      find: (provider: string, id: string): Model | undefined =>
        o.known === undefined || o.known.some((m) => m.provider === provider && m.id === id) ? { provider, id } : undefined,
      isUsingOAuth: (m: Model): boolean => (typeof o.oauth === "function" ? o.oauth(m) : (o.oauth ?? true)),
      getApiKeyForProvider: async (): Promise<string | undefined> => "token",
    },
  };

  const pi = {
    on(name: string, h: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), h]);
      return () => void handlers.set(name, (handlers.get(name) ?? []).filter((x) => x !== h));
    },
    // pi's bus: emit runs the listeners synchronously; `on` returns the unsubscribe.
    events: {
      emit(channel: string, d: unknown) {
        emitted.push([channel, d]);
        for (const l of listeners.get(channel) ?? []) l(d);
      },
      on(channel: string, l: (d: unknown) => void) {
        listeners.set(channel, [...(listeners.get(channel) ?? []), l]);
        return () => void listeners.set(channel, (listeners.get(channel) ?? []).filter((x) => x !== l));
      },
    },
    appendEntry(customType: string, data?: unknown) {
      branch.push({ type: "custom", customType, data });
    },
    sendMessage(msg: unknown, opts?: unknown) {
      sent.push([msg, opts]);
    },
    registerCommand(name: string, c: Command) {
      commands.set(name, c);
    },
  };

  const abort = (): void => {
    order.push("abort");
    run.abort();
  };

  async function fire(name: string, event: object): Promise<unknown[]> {
    order.push(name);
    const out = (async () => {
      const results: unknown[] = [];
      for (const h of handlers.get(name) ?? []) results.push(await h({ type: name, ...event }, ctx));
      return results;
    })();
    inFlight.add(out);
    try {
      return await out;
    } finally {
      inFlight.delete(out);
    }
  }

  return {
    pi: pi as unknown as ExtensionAPI,
    ctx,
    fire,
    bus: { emitted },
    ui: { calls },
    sent,
    branch,
    /** The hooks fired, in order, and each `abort`. */
    order,
    hooks: () => [...handlers.keys()].filter((k) => (handlers.get(k) ?? []).length > 0),
    commands,
    command: async (name: string, args = ""): Promise<void> => commands.get(name)?.handler(args, ctx),
    startRun(): AbortController {
      run = new AbortController();
      return run;
    },
    abort,
    /** pi's teardown order: abort, the run's handlers finish, agent_settled, session_shutdown. */
    async dispose(reason = "quit"): Promise<void> {
      abort();
      await Promise.allSettled([...inFlight]);
      await fire("agent_settled", { aborted: true });
      await fire("session_shutdown", { reason });
    },
  };
}

export type FakeSession = ReturnType<typeof fakeSession>;
