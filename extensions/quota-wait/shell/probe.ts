// One request to a provider's usage endpoint (only with `usageProbe`): the
// windows it reports, or "failed" for anything but a timely 2xx with a payload.
// The request (path and headers) follows @tmustier/pi-session-hud 0.9.0's
// subscription-usage.ts (MIT, see NOTICE).
import type { Adapter } from "../core/adapter.ts";
import type { Reading } from "../core/windows.ts";
import type { Clock } from "./process.ts";

const BASE_URL = "https://api.anthropic.com";
const TIMEOUT_MS = 5000;

type Timers = Pick<Clock, "setTimeout" | "clearTimeout">;
const SYSTEM_TIMERS: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export async function probeUsage(
  a: Adapter,
  token: string,
  f: typeof fetch,
  at: number,
  o: { timeoutMs?: number; baseUrl?: string; clock?: Timers } = {},
): Promise<readonly Reading[] | "failed"> {
  const usage = a.usage;
  if (usage === undefined) return "failed";
  const timers = o.clock ?? SYSTEM_TIMERS;
  const controller = new AbortController();
  const timer = timers.setTimeout(() => controller.abort(), o.timeoutMs ?? TIMEOUT_MS);
  try {
    const response = await f(`${o.baseUrl ?? BASE_URL}${usage.path}`, {
      method: "GET",
      headers: usage.headers(token),
      signal: controller.signal,
    });
    if (!response.ok) return "failed";
    const payload: unknown = await response.json();
    return usage.parse(payload, at);
  } catch {
    return "failed";
  } finally {
    timers.clearTimeout(timer);
  }
}
