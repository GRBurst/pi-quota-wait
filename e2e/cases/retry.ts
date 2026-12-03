// pi's own retry path: a retryable 429 of a used-up five-hour window, held
// until the reset; pi then resends the turn itself. The session records the
// hold (resumeAfterRestart) and closes it.
import { LIMITED_5H } from "../fake-anthropic.ts";
import { failedTurns, records, type Case } from "../harness.ts";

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
    const r = await h.print("hi");
    h.check(r.code === 0, `pi exits 0 (got ${r.code}${r.code === 0 ? "" : `: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}`})`);
    h.check(r.stdout.trim().endsWith("ok"), `the answer is "ok" (got ${JSON.stringify(r.stdout.trim().slice(-80))})`);
    const ev = h.events();
    h.check(ev.map((e) => e.type).join(",") === "start,end", `events start, end (got ${ev.map((e) => e.type).join(",") || "none"})`);
    h.check(ev[0]?.source === "failure-headers", "the start's source is the failure's headers");
    h.check(ev[1]?.outcome === "resumed", "the end resumed");
    const reqs = h.requests();
    h.check(reqs.some((q) => q.at >= RESET_MS), "a request after the reset");
    h.check(reqs.at(-1)?.messages === 1, `the last request has one message, the failed turn dropped (got ${reqs.at(-1)?.messages})`);
    const entries = h.entries();
    const failed = failedTurns(entries);
    const recs = records(entries);
    h.check(failed.length > 0 && recs[0]?.op === "open" && recs[0].i === failed[0]! + 1, "the record opens right after the failed turn");
    h.check(recs.some((x) => x.op === "close" && x.i > (recs[0]?.i ?? Infinity)), "a later record closes it");
  },
};

export default c;
