// pi's retry turned off: a retryable 429 is given up at once, so the
// continuation resends the turn after the reset, once.
import { limited } from "../fake-anthropic.ts";
import { resumedOnce, type Case } from "../harness.ts";

const RESET_MS = 20_000;

const c: Case = {
  script: {
    resetMs: RESET_MS,
    rules: [
      limited(RESET_MS),
      { status: 200, text: "ok" },
    ],
  },
  piSettings: { retry: { enabled: false } },
  async run(h) {
    resumedOnce(h, await h.print("hi"), RESET_MS);
  },
};

export default c;
