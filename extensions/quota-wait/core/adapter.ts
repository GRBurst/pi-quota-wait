// The seam between the core and a provider: how its failure headers and its
// usage endpoint are read. One adapter per configurable provider id.
import { anthropic } from "./adapters/anthropic.ts";
import type { ProviderId } from "./settings.ts";
import type { Reading } from "./windows.ts";

// `decisive`: the response carried the provider's quota headers, so the
// provider itself says whether this failure is a quota failure.
export type FailureEvidence = { readings: Reading[]; decisive: boolean };

export interface Adapter {
  readonly provider: ProviderId;
  fromHeaders(headers: Readonly<Record<string, string>>, at: number): FailureEvidence;
  readonly usage?: {
    path: string;
    headers(token: string): Record<string, string>;
    parse(payload: unknown, at: number): Reading[];
  };
}

export const ADAPTERS: Readonly<Record<ProviderId, Adapter>> = { anthropic };
