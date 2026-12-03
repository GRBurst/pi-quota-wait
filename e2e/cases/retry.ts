// pi's own retry path: a retryable 429 of a used-up five-hour window, held
// until the reset; pi then resends the turn itself. The session records the
// hold (resumeAfterRestart) and closes it.
import { LIMITED_5H } from "../fake-anthropic.ts";
import { failedTurns, records, resumedOnce, type Case } from "../harness.ts";

const RESET_MS = 20_000;

const c: Case = {
  script: {
    resetMs: RESET_MS,
    rules: [
      { untilMs: RESET_MS, status: 429, headers: LIMITED_5H, error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } },
      { status: 200, text: "ok" },
    ],
  },
  settings: { resumeAfterRestart: true },
  async run(h) {
    resumedOnce(h, await h.print("hi"), RESET_MS);
    const entries = h.entries();
    const failed = failedTurns(entries);
    const recs = records(entries);
    h.check(failed.length > 0 && recs[0]?.op === "open" && recs[0].i === failed[0]! + 1, "the record opens right after the failed turn");
    h.check(recs.some((x) => x.op === "close" && x.i > (recs[0]?.i ?? Infinity)), "a later record closes it");
  },
};

export default c;
