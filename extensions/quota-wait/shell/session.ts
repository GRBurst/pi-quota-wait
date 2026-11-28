// One pi session's side of quota-wait: it feeds the provider's responses to
// the process's runtime, holds a turn that failed on a used-up window until
// the window resets, and tells everyone about it (events, display). Every hook
// is registered at install and does nothing until session_start found
// quota-wait enabled.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ADAPTERS } from "../core/adapter.ts";
import { isChildSessionFile } from "../core/restart.ts";
import type { Parsed, ProviderId, Settings } from "../core/settings.ts";
import type { ProcessDeps, Runtime } from "./process.ts";

export type SessionDeps = {
  process: ProcessDeps;
  /** default: settingsOnce */
  settings(d: ProcessDeps, warn: (m: string) => void): Parsed;
  /** default: runtime (it publishes the registry) */
  runtime(d: ProcessDeps, s: Settings): Runtime;
  stderr(line: string): void;
  newId(): string;
};

type Failure = { status: number; headers: Readonly<Record<string, string>>; at: number };

export type SessionState = {
  /** The turn's last provider error response, until the next turn starts. */
  lastFailure?: Failure;
};

const STATES = new WeakMap<object, SessionState>();

/** The live state of the session installed on `pi` (for tests). */
export const stateOf = (pi: object): Readonly<SessionState> | undefined => STATES.get(pi);

type Active = { settings: Settings; rt: Runtime; sessionId: string; isChild: boolean };

export function install(pi: ExtensionAPI, deps: SessionDeps): void {
  const { clock } = deps.process;
  const st: SessionState = {};
  STATES.set(pi, st);
  let on: Active | undefined;

  const warnVia =
    (ctx: ExtensionContext) =>
    (m: string): void =>
      ctx.hasUI ? ctx.ui.notify(m, "warning") : deps.stderr(m);

  const configured = (a: Active, provider: string): provider is ProviderId =>
    (a.settings.providers as readonly string[]).includes(provider) && provider in ADAPTERS;

  pi.on("session_start", (_e, ctx) => {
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
  });

  pi.on("turn_start", () => {
    st.lastFailure = undefined;
  });
}
