// Is a failed assistant message a rate limit? The facts come from the turn's
// last provider response (its status, whether it carried the provider's
// quota headers) and the error text pi put on the message. The text test
// adapts isRateLimitFailure of @tmustier/pi-session-hud 0.9.0's
// rate-limit-retry.ts (MIT, see NOTICE).

export type FailureFacts = { status?: number; decisive: boolean; text?: string };

const BILLING = /billing|insufficient_quota|credit balance/i;
const RATE_LIMIT =
  /rate.?limit|too many requests|usage limit|quota exceeded|subscription_sharing_usage_limit_exceeded/i;
const LEADING_429 = /^\s*429\b/;

// In this order: decisive headers on a 429 win over any text; a billing text
// without them means no; then a 429 or a rate-limit text; otherwise no.
export function rateLimitLike(f: FailureFacts): boolean {
  if (f.status === 429 && f.decisive) return true;
  const text = f.text ?? "";
  if (BILLING.test(text)) return false;
  return f.status === 429 || LEADING_429.test(text) || RATE_LIMIT.test(text);
}
