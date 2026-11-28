// What to do about a failed turn: wait for a window, skip, ask for a usage
// probe, or leave it to pi. Pure: the evidence and the clock come in as values.
import type { FailureEvidence } from "./adapter.ts";
import type { Source } from "./events.ts";
import type { Settings } from "./settings.ts";
import { binding, type Exhausted, type Reading } from "./windows.ts";

export type Evidence = {
  failure?: FailureEvidence;
  episode?: Exhausted;
  lastKnown: readonly Reading[];
  probe?: { readings: readonly Reading[] } | { failed: true };
};

export type Decision =
  | { kind: "not-ours" }
  | { kind: "wait"; exhausted: Exhausted }
  | { kind: "skip"; reason: "beyond-max-wait" | "no-reset"; exhausted?: Exhausted }
  | { kind: "probe" };

type Limits = Pick<Settings, "maxWaitMs" | "marginMs" | "usageProbe">;

// A failure's own headers and a probe count a window as used up at 100 %; the
// last reading seen before the failure at 99 %.
const FAILURE_THRESHOLD = 1;
const LAST_KNOWN_THRESHOLD = 0.99;

const exhaustedFrom = (r: Reading, source: Source): Exhausted => ({
  provider: r.provider,
  window: r.window,
  ...(r.scope === undefined ? {} : { scope: r.scope }),
  resetAt: r.resetAt,
  source,
});

// The evidence chain, most direct first: this failure's headers (they alone
// can say "not ours"), the episode other sessions armed, the last reading seen,
// a usage probe, nothing.
export function decide(ev: Evidence, provider: string, model: string, now: number, s: Limits): Decision {
  const ofProvider = (rs: readonly Reading[]): readonly Reading[] => rs.filter((r) => r.provider === provider);
  const bounded = (x: Exhausted): Decision =>
    x.resetAt + s.marginMs - now <= s.maxWaitMs
      ? { kind: "wait", exhausted: x }
      : { kind: "skip", reason: "beyond-max-wait", exhausted: x };

  if (ev.failure?.decisive) {
    const b = binding(ofProvider(ev.failure.readings), model, now, FAILURE_THRESHOLD);
    if (b) return bounded(exhaustedFrom(b, "failure-headers"));
    // A rejection no reading times: a quota failure this build cannot wait for.
    return ev.failure.rejected ? { kind: "skip", reason: "no-reset" } : { kind: "not-ours" };
  }

  const { episode } = ev;
  if (episode !== undefined && episode.provider === provider && episode.resetAt > now) {
    return bounded({ ...episode, source: "episode" });
  }

  const known = binding(ofProvider(ev.lastKnown), model, now, LAST_KNOWN_THRESHOLD);
  if (known) return bounded(exhaustedFrom(known, "last-known"));

  if (!s.usageProbe) return { kind: "skip", reason: "no-reset" };
  if (ev.probe === undefined) return { kind: "probe" };
  if ("failed" in ev.probe) return { kind: "skip", reason: "no-reset" };
  const probed = binding(ofProvider(ev.probe.readings), model, now, FAILURE_THRESHOLD);
  return probed ? bounded(exhaustedFrom(probed, "usage-probe")) : { kind: "not-ours" };
}
