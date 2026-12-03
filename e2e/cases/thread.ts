// Message threads (offline, by the model's compat flag): the resend after a
// hold is the failed request again, the same messages and the same thread
// field, and the run completes.
import { LIMITED_5H } from "../fake-anthropic.ts";
import { MODEL, resumedOnce, type Case } from "../harness.ts";

const RESET_MS = 20_000;

const c: Case = {
  script: {
    resetMs: RESET_MS,
    rules: [
      { untilMs: RESET_MS, status: 429, headers: LIMITED_5H, error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } },
      { status: 200, text: "ok" },
    ],
  },
  provider: { modelOverrides: { [MODEL]: { compat: { supportsMessageThreads: true } } } },
  async run(h) {
    resumedOnce(h, await h.print("hi"), RESET_MS);
    const reqs = h.requests();
    const failed = reqs[0];
    const resent = reqs.find((q) => q.at >= RESET_MS);
    const thread = JSON.stringify(failed?.extra.thread);
    h.check(failed?.extra.thread !== undefined, `the failed request is a thread request (got ${thread})`);
    h.check(resent !== undefined && JSON.stringify(resent.extra.thread) === thread, `the resend has the failed request's thread field ${thread} (got ${JSON.stringify(resent?.extra.thread)})`);
    h.check(
      resent !== undefined && resent.messages === failed?.messages && JSON.stringify(resent.users) === JSON.stringify(failed.users),
      `the resend has the failed request's messages (got ${resent?.messages}, want ${failed?.messages})`,
    );
  },
};

export default c;
