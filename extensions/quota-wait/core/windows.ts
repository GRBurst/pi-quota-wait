// Quota windows as the core sees them: what a provider reported (a reading)
// and what is known to be used up (an exhausted window).
import type { Source, WindowId } from "./events.ts";

// One window of one provider, as reported at `observedAt` (epoch ms).
// `utilization` is a fraction (0..1); `scope` names a model family ("opus")
// when the window binds only those models.
export type Reading = {
  provider: string;
  window: WindowId;
  scope?: string;
  utilization?: number;
  status?: string;
  resetAt: number;
  observedAt: number;
};

export type Exhausted = { provider: string; window: WindowId; scope?: string; resetAt: number; source: Source };

// Waiters on the same window share an episode.
export const episodeKey = (e: { provider: string; window: WindowId; scope?: string }): string =>
  `${e.provider}|${e.window}|${e.scope ?? ""}`;

// A scoped window ("opus") binds only models of that family.
export const appliesTo = (scope: string | undefined, model: string): boolean =>
  !scope || model.toLowerCase().includes(scope);

// Used up: rejected, or a utilization (a fraction) at the threshold.
export const isExhausted = (r: Pick<Reading, "status" | "utilization">, threshold: number): boolean =>
  r.status === "rejected" || (r.utilization ?? 0) >= threshold;

// The window to wait for: of the applicable readings that are used up and
// reset in the future, the one that resets last. `threshold` is the
// utilization (a fraction) that counts as used up.
export function binding(rs: readonly Reading[], model: string, now: number, threshold: number): Reading | undefined {
  return rs
    .filter((r) => appliesTo(r.scope, model) && r.resetAt > now && isExhausted(r, threshold))
    .reduce<Reading | undefined>((latest, r) => (latest === undefined || r.resetAt > latest.resetAt ? r : latest), undefined);
}
