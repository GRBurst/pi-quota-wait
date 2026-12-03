// The continuation path: a 429 whose text pi takes for a non-retryable quota
// error, so pi gives the turn up; held until the reset, quota-wait drops the
// failed turn and goes on once.
import { LIMITED_5H } from "../fake-anthropic.ts";
import { resumedOnce, type Case } from "../harness.ts";

const RESET_MS = 20_000;

const c: Case = {
  script: {
    resetMs: RESET_MS,
    rules: [
      { untilMs: RESET_MS, status: 429, headers: LIMITED_5H, error: { type: "rate_limit_error", message: "quota exceeded" } },
      { status: 200, text: "ok" },
    ],
  },
  async run(h) {
    resumedOnce(h, await h.print("hi"), RESET_MS);
    const after = h.requests().filter((q) => q.at >= RESET_MS);
    h.check(after.length === 1, `one request after the reset (got ${after.length})`);
  },
};

export default c;
