// `<agentDir>/quota-wait/settings.json`: the keys, their defaults and their
// validation. No import on purpose: pi-setup runs this file with bare node to
// check what it writes. Strict: an unknown key or a wrong value refuses the
// whole file (the caller then stays off), so a typo never runs the defaults.

export const PROVIDERS = ["anthropic"] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export type Settings = Readonly<{
  enabled: boolean;
  providers: readonly ProviderId[];
  maxWaitMs: number;
  marginMs: number;
  jitterMs: readonly [number, number];
  staggerMs: number;
  leadTimeoutMs: number;
  maxWaitsPerRun: number;
  usageProbe: boolean;
  resumeAfterRestart: boolean;
}>;

export const DEFAULTS: Settings = Object.freeze({
  enabled: false,
  providers: Object.freeze(["anthropic"] as const),
  maxWaitMs: 6 * 60 * 60 * 1000,
  marginMs: 5000,
  jitterMs: Object.freeze([1000, 30_000] as const),
  staggerMs: 1000,
  leadTimeoutMs: 90_000,
  maxWaitsPerRun: 3,
  usageProbe: false,
  resumeAfterRestart: false,
});

export type Parsed = { ok: true; settings: Settings } | { ok: false; reason: string };

// A reader turns a raw value into a setting. It returns nothing for a value it
// refuses; the reason is always the same sentence, `expects`.
type Reader<T> = { expects: string; read(raw: unknown): { value: T } | undefined };

const isInteger = (raw: unknown, min: number): raw is number => typeof raw === "number" && Number.isInteger(raw) && raw >= min;

const flag: Reader<boolean> = {
  expects: "a boolean",
  read: (raw) => (typeof raw === "boolean" ? { value: raw } : undefined),
};

const integerFrom = (min: number): Reader<number> => ({
  expects: min > 0 ? "a positive integer" : "a non-negative integer",
  read: (raw) => (isInteger(raw, min) ? { value: raw } : undefined),
});

const integerIn = (min: number, max: number): Reader<number> => ({
  expects: `an integer from ${min} to ${max}`,
  read: (raw) => (isInteger(raw, min) && raw <= max ? { value: raw } : undefined),
});

const providers: Reader<readonly ProviderId[]> = {
  expects: `a non-empty array of ${PROVIDERS.join(", ")}`,
  read: (raw) => {
    const known = (p: unknown): p is ProviderId => PROVIDERS.some((id) => id === p);
    return Array.isArray(raw) && raw.length > 0 && raw.every(known) ? { value: Object.freeze([...raw]) } : undefined;
  },
};

// Jitter spreads processes waking at one reset; more than a few minutes only
// delays the resume.
const MAX_JITTER_MS = 5 * 60 * 1000;

const jitter: Reader<readonly [number, number]> = {
  expects: `[min, max], integers with 0 <= min <= max <= ${MAX_JITTER_MS}`,
  read: (raw) => {
    if (!Array.isArray(raw) || raw.length !== 2) return undefined;
    const [min, max] = raw;
    return isInteger(min, 0) && isInteger(max, min) && max <= MAX_JITTER_MS ? { value: Object.freeze([min, max] as const) } : undefined;
  },
};

// The longest quota window is 7 days; a longer wait could carry a wake time
// past the Date range.
const MAX_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

const READERS: { [K in keyof Settings]: Reader<Settings[K]> } = {
  enabled: flag,
  providers,
  maxWaitMs: integerIn(1, MAX_WAIT_MS),
  marginMs: integerFrom(0),
  jitterMs: jitter,
  staggerMs: integerFrom(0),
  leadTimeoutMs: integerFrom(1),
  maxWaitsPerRun: integerFrom(1),
  usageProbe: flag,
  resumeAfterRestart: flag,
};

const refuse = (reason: string): Parsed => ({ ok: false, reason });
const isTable = (raw: unknown): raw is Record<string, unknown> => typeof raw === "object" && raw !== null && !Array.isArray(raw);

// `undefined` is a missing file: the defaults.
export function parseSettings(raw: unknown): Parsed {
  if (raw === undefined) return { ok: true, settings: DEFAULTS };
  if (!isTable(raw)) return refuse("settings must be a JSON object");

  const keys = Object.keys(READERS) as (keyof Settings)[];
  const unknown = Object.keys(raw).find((key) => !Object.hasOwn(READERS, key));
  if (unknown !== undefined) return refuse(`unknown key ${unknown}`);

  // Each value comes from the reader of its own key, so the table assembles a Settings.
  const parsed: Record<string, unknown> = {};
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) {
      parsed[key] = DEFAULTS[key];
      continue;
    }
    const read = READERS[key].read(raw[key]);
    if (read === undefined) return refuse(`${key} must be ${READERS[key].expects}`);
    parsed[key] = read.value;
  }
  return { ok: true, settings: Object.freeze(parsed) as Settings };
}
