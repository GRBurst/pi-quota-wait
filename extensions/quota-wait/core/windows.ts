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
