// An abort during a hold (RPC): the wait ends cancelled for "abort" once the
// run settled and the grace passed, no request goes out after the abort, and
// the run settles as an error.
import { limited } from "../fake-anthropic.ts";
import { sleep, type Case } from "../harness.ts";

const RESET_MS = 12_000;
// The abort's end comes this long after the settle at the latest (the grace of 2 s, and slack).
const END_WITHIN_MS = 3_000;

const c: Case = {
  script: { resetMs: RESET_MS, rules: [limited(RESET_MS), { status: 200, text: "ok" }] },
  async run(h) {
    const pi = h.rpc();
    pi.send({ id: "p", type: "prompt", message: "hi" });
    if (!h.check(await h.until(() => h.events().some((e) => e.type === "start"), 30_000), "a wait starts")) return;
    const abortAt = h.fake.elapsed();
    pi.send({ id: "a", type: "abort" });
    const settledAfterAbort = (): number => pi.lines.findIndex((l) => l.type === "agent_settled");
    h.check(await h.until(() => settledAfterAbort() >= 0, 10_000), "the run settles");
    const settled = pi.lines[settledAfterAbort()];
    const settledAt = pi.arrived[settledAfterAbort()] ?? Date.now();
    const failed = pi.lines.filter((l) => l.type === "message_end" && (l.message as { role?: string } | undefined)?.role === "assistant");
    const stop = (failed.at(-1)?.message as { stopReason?: string } | undefined)?.stopReason;
    h.check(stop === "error" || stop === "aborted", `the run's last answer failed (stop reason ${stop})`);
    h.check(settled !== undefined, `the stream reports the settle (${JSON.stringify(settled)})`);
    const ended = await h.until(() => h.events().some((e) => e.type === "end"), END_WITHIN_MS + 2_000);
    const endSeenAt = Date.now();
    const endIndex = h.events().findIndex((e) => e.type === "end");
    h.check(ended, "the wait ends");
    const ev = h.events();
    h.check(ev.map((e) => e.type).join(",") === "start,end", `events start, end (got ${ev.map((e) => e.type).join(",")})`);
    h.check(ev[endIndex]?.outcome === "cancelled" && ev[endIndex]?.reason === "abort", `the end is cancelled for "abort" (got ${ev[endIndex]?.outcome} ${ev[endIndex]?.reason})`);
    h.check(endSeenAt - settledAt <= END_WITHIN_MS, `the end comes within the grace after the settle (${endSeenAt - settledAt} ms)`);
    // Past the reset and pi's first retry delay: nothing may go out.
    while (h.fake.elapsed() < RESET_MS + 4_000) await sleep(200);
    const late = h.requests().filter((q) => q.at >= abortAt);
    h.check(late.length === 0, `no request after the abort (got ${late.map((q) => q.at).join(", ") || "none"})`);
    await pi.quit();
  },
};

export default c;
