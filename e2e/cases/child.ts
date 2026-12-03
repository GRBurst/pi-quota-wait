// A child of the actor (pi-setup's actor-subagents, $QW_ACTOR) and its parent
// hit the same used-up window: both wait for one reset (one lead), the child's
// roster status shows the wait, the parent never hears of an error from it,
// and both resume.
import { join } from "node:path";
import { limited } from "../fake-anthropic.ts";
import { EXTENSION, PROBE, type Case } from "../harness.ts";

const RESET_MS = 15_000;
const TASK = "child task";
const ERROR_NOTICE = "entered the error state";
const actor = process.env.QW_ACTOR;
const SPAWN = { name: "spawn_subagent", input: { name: "kid", systemPrompt: "You help.", message: TASK } };

const c: Case = {
  script: {
    resetMs: RESET_MS,
    rules: [
      // The child: its task, until it is done.
      { ...limited(RESET_MS), matchUser: TASK },
      { matchUser: TASK, status: 200, text: "child done" },
      // The parent: its first request spawns the child, every later one waits for the reset.
      // pi-actor-subagents reads the models in the background at load, and a spawn before that
      // fails with "unknown model" (an upstream race): the spawn comes a second late, and one
      // that still fails is spawned again.
      { matchLastUser: "start the child", status: 200, delayMs: 1000, tool: SPAWN },
      { matchLastUser: "unknown model", status: 200, delayMs: 1000, tool: SPAWN },
      limited(RESET_MS),
      { status: 200, text: "ok" },
    ],
  },
  // A short grace: an error notice for the waiting child would come long before the reset.
  files: { "actor-subagents/settings.json": { childExtensions: [EXTENSION, PROBE], errorNoticeGraceMs: 1000 } },
  async run(h) {
    if (!h.check(actor !== undefined && actor !== "", "$QW_ACTOR names the actor's package")) return;
    const pi = h.rpc([], [join(actor as string, "extensions/actor-subagents/index.ts")]);
    pi.send({ id: "p", type: "prompt", message: "start the child" });
    const ends = (): number => h.events().filter((e) => e.type === "end").length;
    h.check(await h.until(() => ends() >= 2, RESET_MS + 40_000), `both waits end (got ${ends()})`);
    // The child's answer reaches the parent, which answers it: the swarm is at rest.
    await h.until(() => h.requests().some((q) => q.users.some((u) => u.includes("child done")) && q.at >= RESET_MS), 15_000);
    await h.until(() => pi.lines.filter((l) => l.type === "agent_settled").length >= 1 && pi.lines.at(-1)?.type === "agent_settled", 10_000);
    h.check(h.requests().some((q) => q.messages === 1 && q.lastUser.includes(TASK)), "the child runs");
    const ev = h.events();
    const starts = ev.filter((e) => e.type === "start");
    h.check(starts.length === 2 && new Set(starts.map((e) => e.sessionId)).size === 2, `two sessions start a wait (got ${starts.length})`);
    h.check(starts.filter((e) => e.role === "lead").length === 1, `one of them leads (roles ${starts.map((e) => e.role).join(", ")})`);
    const resumed = ev.filter((e) => e.type === "end" && e.outcome === "resumed");
    h.check(resumed.length === 2, `both resume (got ${ev.filter((e) => e.type === "end").map((e) => `${e.outcome} ${e.reason ?? ""}`).join(", ")})`);
    const childStatus = h.statuses().filter((s) => s.session.includes(`${"/"}subagents${"/"}`) && s.key === "quota-wait");
    h.check(childStatus.some((s) => s.text?.includes("⏳") === true), `the child's roster status shows the wait (got ${JSON.stringify(childStatus.map((s) => s.text))})`);
    h.check(childStatus.length > 0 && childStatus.at(-1)?.text === undefined, "and is cleared after it");
    const noticed = pi.lines.some((l) => JSON.stringify(l).includes(ERROR_NOTICE)) || h.requests().some((q) => q.users.some((u) => u.includes(ERROR_NOTICE)));
    h.check(childStatus.length > 0 && !noticed, "the parent hears of no error of the child");
    await pi.quit();
  },
};

export default c;
