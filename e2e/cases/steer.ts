// Input typed during a hold (RPC steer) queues and goes out with the resumed
// run, once.
import { limited } from "../fake-anthropic.ts";
import type { Case } from "../harness.ts";

const RESET_MS = 12_000;
const STEER = "also say two";

const c: Case = {
  script: { resetMs: RESET_MS, rules: [limited(RESET_MS), { status: 200, text: "ok" }] },
  async run(h) {
    const pi = h.rpc();
    pi.send({ id: "p", type: "prompt", message: "hi" });
    if (!h.check(await h.until(() => h.events().some((e) => e.type === "start"), 30_000), "a wait starts")) return;
    pi.send({ id: "s", type: "steer", message: STEER });
    h.check(await h.until(() => pi.has((l) => l.type === "response" && l.id === "s" && l.success === true), 5_000), "pi takes the steer during the wait");
    h.check(await h.until(() => pi.has((l) => l.type === "agent_settled"), RESET_MS + 20_000), "the run settles");
    const ev = h.events();
    h.check(ev.map((e) => (e.type === "end" ? `end ${e.outcome}` : e.type)).join(",") === "start,end resumed", `events start, end resumed (got ${ev.map((e) => e.type).join(",")})`);
    const reqs = h.requests();
    const before = reqs.filter((q) => q.at < RESET_MS && q.users.some((u) => u.includes(STEER)));
    const carrying = reqs.filter((q) => q.at >= RESET_MS && q.users.some((u) => u.includes(STEER)));
    h.check(before.length === 0, "nothing goes out with the steer before the reset");
    h.check(carrying.length === 1, `after the reset exactly one request carries the steer (got ${carrying.length})`);
    const times = carrying[0]?.users.filter((u) => u.includes(STEER)).length;
    h.check(times === 1, `that request carries it once (got ${times})`);
    await pi.quit();
  },
};

export default c;
