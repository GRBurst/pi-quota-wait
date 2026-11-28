import { test } from "node:test";
import assert from "node:assert/strict";
import { rateLimitLike, type FailureFacts } from "../extensions/quota-wait/core/classify.ts";

const REJECTED: FailureFacts = { status: 429, decisive: true };
const PLAIN = (text: string | undefined, status?: number): FailureFacts =>
  status === undefined ? { decisive: false, text } : { status, decisive: false, text };

const CASES: readonly (readonly [string, FailureFacts, boolean])[] = [
  // 1. a 429 with decisive headers is rate limiting, whatever the text says
  ["decisive 429, retry-delay text", { ...REJECTED, text: "Server requested 900s retry delay (max: 60s)" }, true],
  ["decisive 429, billing text (1 beats 2)", { ...REJECTED, text: "billing" }, true],
  ["decisive 429, no text", REJECTED, true],
  ["decisive headers on a 500 are not step 1", { status: 500, decisive: true, text: "boom" }, false],
  // 2. a billing text, without decisive headers, is not
  ["rate limit and billing", PLAIN("rate limit exceeded, check billing", 429), false],
  ["insufficient_quota", PLAIN("insufficient_quota"), false],
  ["credit balance", PLAIN("Your credit balance is too low"), false],
  ["billing beats a leading 429", PLAIN("429 billing_error"), false],
  // 3. a 429, a leading 429 or a rate-limit text is
  ["429 status, no text", PLAIN(undefined, 429), true],
  ["429 status, empty text", PLAIN("", 429), true],
  ["429 in the text", PLAIN('429 {"type":"error","error":{"type":"rate_limit_error"}}'), true],
  ["429 after white space", PLAIN("  429 slow down"), true],
  ["usage limit", PLAIN("usage limit reached"), true],
  ["quota exceeded", PLAIN("quota exceeded"), true],
  ["subscription_sharing_usage_limit_exceeded", PLAIN("subscription_sharing_usage_limit_exceeded"), true],
  ["too many requests", PLAIN("Too Many Requests"), true],
  ["rate-limit with a hyphen", PLAIN("rate-limit"), true],
  ["rate limit on another status", PLAIN("rate limit", 500), true],
  // 4. anything else is not
  ["prompt too long", PLAIN("prompt is too long", 400), false],
  ["no text, no status", PLAIN(undefined), false],
  ["overloaded", PLAIN("overloaded", 529), false],
  ["a 429 inside a word", PLAIN("x429"), false],
  ["429 not leading", PLAIN("error 429"), false],
];

test("precedence table", () => {
  for (const [name, facts, want] of CASES) {
    assert.equal(rateLimitLike(facts), want, name);
  }
});
