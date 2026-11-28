// Type-level tests, compiled by the `typecheck` check, never run: every event
// constructor's result is a QuotaWaitEvent; a skip needs no window; the
// registry literal satisfies the contract; what v1 does not allow is rejected.
import {
  endEvent,
  skipEvent,
  startEvent,
  type QuotaWaitEvent,
  type QuotaWaitRegistryV1,
  type Source,
} from "../extensions/quota-wait/core/events.ts";

const who = { sessionId: "s", provider: "anthropic", model: "m" };

export const started: QuotaWaitEvent = startEvent(
  { ...who, waitId: "w", window: "5h", resetAt: 1, wakeAt: 2, source: "failure-headers", role: "lead", mode: "hold" },
  0,
);

export const ended: QuotaWaitEvent = endEvent(
  { ...who, waitId: "w", window: "7d", scope: "opus", resetAt: 1, waitedMs: 1, rearms: 0, role: "follower", mode: "restart", outcome: "cancelled", reason: "shutdown" },
  0,
);

export const skipped: QuotaWaitEvent = skipEvent({ ...who, reason: "no-reset" }, 0);

export const registry: QuotaWaitRegistryV1 = { version: 1, waits: () => [], subscribe: () => () => {} };

export const restartSource: Source = "restart-record";

// @ts-expect-error a cancelled end names its reason
endEvent({ ...who, waitId: "w", window: "5h", resetAt: 1, waitedMs: 1, rearms: 0, role: "lead", mode: "hold", outcome: "cancelled" }, 0);

// @ts-expect-error "state-file" is not a source (design r3)
export const removedSource: Source = "state-file";

// @ts-expect-error the registry is v1
export const otherVersion: QuotaWaitRegistryV1 = { version: 2, waits: () => [], subscribe: () => () => {} };
