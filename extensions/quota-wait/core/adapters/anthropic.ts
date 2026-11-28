// Anthropic: the rate-limit headers of a failed response (prefix
// `anthropic-ratelimit-unified-`, keys lowercase as pi hands them over; resets
// are Unix seconds, utilization a fraction) and the usage endpoint's payload
// (percent, ISO resets). The payload reading adapts @tmustier/pi-session-hud
// 0.9.0's subscription-usage.ts (MIT, see NOTICE).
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

// Decimal notation only: Number() would read "0x10" and "0b11" as numbers.
const DECIMAL = /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i;

const numberOf = (raw: string | undefined): number | undefined => {
  if (raw === undefined || !DECIMAL.test(raw)) return undefined;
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

// The overall reset (Unix s), else the retry delay counted from the response.
const overallResetOf = (h: Headers, at: number): number | undefined =>
  timeOf(h[`${PREFIX}reset`]) ?? timeOf(h["retry-after"], at);

// A window's own reset; a used-up window without one takes the overall reset.
// An allowed window without its own reset gives nothing.
function windowReading(h: Headers, window: WindowId, at: number): Reading | undefined {
  const status = h[`${PREFIX}${window}-status`];
  const utilization = numberOf(h[`${PREFIX}${window}-utilization`]);
  const usedUp = status === "rejected" || (utilization ?? 0) >= 1;
  const resetAt = timeOf(h[`${PREFIX}${window}-reset`]) ?? (usedUp ? overallResetOf(h, at) : undefined);
  if (resetAt === undefined) return undefined;
  return reading({ window, utilization, status, resetAt, observedAt: at });
}

// representative-claim names the window that decided the overall status.
function claimOf(raw: string | undefined): { window: WindowId; scope?: string } | undefined {
  if (raw === "five_hour") return { window: "5h" };
  if (raw === "seven_day") return { window: "7d" };
  const family = raw?.startsWith("seven_day_") ? raw.slice("seven_day_".length) : "";
  return family === "" ? undefined : { window: "7d", scope: family.toLowerCase() };
}

const isExhausted = (r: Reading): boolean => r.status === "rejected" || (r.utilization ?? 0) >= 1;

// Header names are case-insensitive (HTTP); the adapter reads them lowercase.
export function fromHeaders(raw: Headers, at: number): FailureEvidence {
  const h: Headers = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]));
  const readings = WINDOWS.flatMap((w) => windowReading(h, w, at) ?? []);
  const decisive = Object.keys(h).some((k) => k.startsWith(PREFIX));

  // A rejection no window shows: take the claimed window, with the overall
  // reset, else the retry delay counted from the response.
  const claim = claimOf(h[`${PREFIX}representative-claim`]);
  if (h[`${PREFIX}status`] === "rejected" && !readings.some(isExhausted) && claim !== undefined) {
    const resetAt = overallResetOf(h, at);
    if (resetAt !== undefined) readings.push(reading({ ...claim, status: "rejected", resetAt, observedAt: at }));
  }
  const rejected = h[`${PREFIX}status`] === "rejected";
  return rejected ? { readings, decisive, rejected: true } : { readings, decisive };
}

// The usage endpoint's windows; the scoped ones bind only models of that family.
const USAGE_WINDOWS: readonly { key: string; window: WindowId; scope?: string }[] = [
  { key: "five_hour", window: "5h" },
  { key: "seven_day", window: "7d" },
  { key: "seven_day_opus", window: "7d", scope: "opus" },
  { key: "seven_day_sonnet", window: "7d", scope: "sonnet" },
];

// A number, or a numeric string (the payload's utilization is in percent).
function percentOf(value: unknown): number | undefined {
  const n = typeof value === "string" ? numberOf(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

// A window without a utilization or without a reset gives nothing to wait for.
function usageReading(w: (typeof USAGE_WINDOWS)[number], raw: unknown, at: number): Reading | undefined {
  const fields = typeof raw === "object" && raw !== null ? (raw as { utilization?: unknown; resets_at?: unknown }) : {};
  const percent = percentOf(fields.utilization);
  const resetAt = typeof fields.resets_at === "string" ? Date.parse(fields.resets_at) : Number.NaN;
  if (percent === undefined || Number.isNaN(resetAt)) return undefined;
  return reading({ window: w.window, scope: w.scope, utilization: percent / 100, resetAt, observedAt: at });
}

export function fromUsage(payload: unknown, at: number): Reading[] {
  if (typeof payload !== "object" || payload === null) return [];
  const windows = payload as Record<string, unknown>;
  return USAGE_WINDOWS.flatMap((w) => usageReading(w, windows[w.key], at) ?? []);
}

export const anthropic: Adapter = {
  provider: PROVIDER,
  fromHeaders,
  usage: {
    path: "/api/oauth/usage",
    headers: (token) => ({ authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }),
    parse: fromUsage,
  },
};
