// Anthropic: the rate-limit headers of a failed response, prefix
// `anthropic-ratelimit-unified-`, keys lowercase (pi hands them over so).
// Resets are Unix seconds, utilization a fraction.
import type { Adapter, FailureEvidence } from "../adapter.ts";
import type { WindowId } from "../events.ts";
import type { Reading } from "../windows.ts";

const PROVIDER = "anthropic";
const PREFIX = "anthropic-ratelimit-unified-";
const WINDOWS: readonly WindowId[] = ["5h", "7d"];
// The largest time a Date holds; anything later cannot be written as a timestamp.
const MAX_DATE_MS = 8.64e15;

type Headers = Readonly<Record<string, string>>;

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const numberOf = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
};

// `base` + `raw` seconds as epoch ms, if that is a time at all.
const timeOf = (raw: string | undefined, base = 0): number | undefined => {
  const seconds = numberOf(raw);
  if (seconds === undefined) return undefined;
  const ms = base + seconds * 1000;
  return Math.abs(ms) <= MAX_DATE_MS ? ms : undefined;
};

const reading = (r: Omit<Reading, "provider">): Reading => ({ provider: PROVIDER, ...defined(r) });

function windowReading(h: Headers, window: WindowId, at: number): Reading | undefined {
  const resetAt = timeOf(h[`${PREFIX}${window}-reset`]);
  if (resetAt === undefined) return undefined;
  return reading({
    window,
    utilization: numberOf(h[`${PREFIX}${window}-utilization`]),
    status: h[`${PREFIX}${window}-status`],
    resetAt,
    observedAt: at,
  });
}

// representative-claim names the window that decided the overall status.
function claimOf(raw: string | undefined): { window: WindowId; scope?: string } | undefined {
  if (raw === "five_hour") return { window: "5h" };
  if (raw === "seven_day") return { window: "7d" };
  const family = raw?.startsWith("seven_day_") ? raw.slice("seven_day_".length) : "";
  return family === "" ? undefined : { window: "7d", scope: family.toLowerCase() };
}

const isExhausted = (r: Reading): boolean => r.status === "rejected" || (r.utilization ?? 0) >= 1;

export function fromHeaders(h: Headers, at: number): FailureEvidence {
  const readings = WINDOWS.flatMap((w) => windowReading(h, w, at) ?? []);
  const decisive = Object.keys(h).some((k) => k.startsWith(PREFIX));

  // A rejection no window shows: take the claimed window, with the overall
  // reset, else the retry delay counted from the response.
  const claim = claimOf(h[`${PREFIX}representative-claim`]);
  if (h[`${PREFIX}status`] === "rejected" && !readings.some(isExhausted) && claim !== undefined) {
    const resetAt = timeOf(h[`${PREFIX}reset`]) ?? timeOf(h["retry-after"], at);
    if (resetAt !== undefined) readings.push(reading({ ...claim, status: "rejected", resetAt, observedAt: at }));
  }
  return { readings, decisive };
}

export const anthropic: Adapter = { provider: PROVIDER, fromHeaders };
