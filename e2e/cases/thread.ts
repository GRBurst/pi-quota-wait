// Message threads (offline, by the model's compat flag): the resend after a
// hold is the failed request again, the same messages and the same body
// (its thread field included), and the run completes. A one-turn run makes
// a "create" thread; in a later turn ("continue") pi itself drops the thread
// after a failure and resends as a new "create": pi's behaviour, not tested.
import { limited } from "../fake-anthropic.ts";
import { MODEL, resumedOnce, type Case } from "../harness.ts";

const RESET_MS = 20_000;

const c: Case = {
  script: {
    resetMs: RESET_MS,
    rules: [
      limited(RESET_MS),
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
    h.check(resent !== undefined && JSON.stringify(resent.extra) === JSON.stringify(failed?.extra), `and the rest of its body (got ${JSON.stringify(resent?.extra)}, want ${JSON.stringify(failed?.extra)})`);
    h.check(
      resent !== undefined && resent.messages === failed?.messages && JSON.stringify(resent.users) === JSON.stringify(failed.users),
      `the resend has the failed request's messages (got ${resent?.messages}, want ${failed?.messages})`,
    );
  },
};

export default c;
