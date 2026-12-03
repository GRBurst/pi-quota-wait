// Surviving a restart (resumeAfterRestart, RPC, a session dir), three
// scenarios side by side: a quit (SIGTERM) or a crash (SIGKILL) during a hold
// leaves the record open, and the restarted session resumes once after the
// reset; an abort before the quit closes the record, and the restarted session
// does not resume.
import { limited } from "../fake-anthropic.ts";
import { records, sleep, type Case, type Event, type Harness } from "../harness.ts";

const RESET_MS = 20_000;
const RESUME = "quota-wait-resume";
const RESUME_TEXT = "Quota window reset; continuing the interrupted run.";

const lastRecord = (h: Harness): string | undefined => records(h.entries()).at(-1)?.op;
const resumes = (h: Harness): number => h.entries().filter((e) => e.type === "custom_message" && e.customType === RESUME).length;

// A run that holds, as far as its open record.
async function holding(h: Harness) {
  const pi = h.rpc();
  pi.send({ id: "p", type: "prompt", message: "hi" });
  const held = await h.until(() => h.events().some((e) => e.type === "start") && lastRecord(h) === "open", 30_000);
  return { pi, held: h.check(held, "a hold starts and records itself") };
}

// Interrupted by `signal`: the restarted session resumes once, after the reset.
async function resumesOnce(h: Harness, signal: NodeJS.Signals): Promise<void> {
  const { pi, held } = await holding(h);
  if (!held) return;
  await pi.kill(signal);
  const ended = h.events().filter((e) => e.type === "end").map((e) => `${e.outcome} ${e.reason}`);
  // A quit ends the hold for "shutdown"; a crash ends nothing.
  const want = signal === "SIGKILL" ? "" : "cancelled shutdown";
  h.check(ended.join(",") === want, `the hold ends as ${want || "nothing"} (got ${ended.join(",") || "nothing"})`);
  h.check(lastRecord(h) === "open", `after the ${signal} the record is still open (last: ${lastRecord(h)})`);
  const file = h.sessionFiles()[0] as string;
  const again = h.rpc(["--session", file]);
  const waiter = (): Event[] => h.events().filter((e) => e.mode === "restart");
  const done = (): boolean => waiter().some((e) => e.type === "end") && again.has((l) => l.type === "agent_settled");
  h.check(await h.until(done, RESET_MS + 30_000), "the restarted session waits, resumes and settles");
  const ev = waiter();
  h.check(ev[0]?.type === "start" && ev[0].mode === "restart", `a restart waiter starts (got ${ev[0]?.type} ${ev[0]?.mode})`);
  h.check(ev[1]?.type === "end" && ev[1].outcome === "resumed", `and resumes (got ${ev[1]?.type} ${ev[1]?.outcome})`);
  h.check(resumes(h) === 1, `one resume message (got ${resumes(h)})`);
  const carrying = h.requests().filter((q) => q.users.some((u) => u.includes(RESUME_TEXT)));
  h.check(carrying.length === 1 && (carrying[0]?.at ?? 0) >= RESET_MS, `it goes out once, after the reset (at ${carrying.map((q) => q.at).join(", ")})`);
  h.check(lastRecord(h) === "close", `the record is closed (last: ${lastRecord(h)})`);
  await again.quit();
}

// An abort (an Esc) and then a quit: the restarted session does not resume.
async function abortThenQuit(h: Harness): Promise<void> {
  const { pi, held } = await holding(h);
  if (!held) return;
  pi.send({ id: "a", type: "abort" });
  // The abort is an Esc once nothing follows it for a while: its end says so.
  await h.until(() => h.events().some((e) => e.type === "end"), 10_000);
  const ended = h.events().filter((e) => e.type === "end").map((e) => `${e.outcome} ${e.reason}`);
  h.check(ended.join(",") === "cancelled abort", `the hold ends for "abort" before the quit (got ${ended.join(",") || "nothing"})`);
  await pi.kill("SIGTERM");
  h.check(lastRecord(h) === "close", `the abort closed the record (last: ${lastRecord(h)})`);
  const file = h.sessionFiles()[0] as string;
  const again = h.rpc(["--session", file]);
  while (h.fake.elapsed() < RESET_MS + 4_000) await sleep(200);
  // The restarted pi still runs and holds this session: what follows is no vacuous pass.
  again.send({ id: "s", type: "get_state" });
  const state = (l: Record<string, unknown>): boolean =>
    l.type === "response" && l.id === "s" && l.success === true && (l.data as { sessionFile?: unknown } | undefined)?.sessionFile === file;
  h.check((await h.until(() => again.has(state), 10_000)) && again.child.exitCode === null, "the restarted session runs, on the same file");
  h.check(resumes(h) === 0, `no resume message (got ${resumes(h)})`);
  h.check(!h.events().some((e) => e.type === "start" && e.mode === "restart"), "no restart waiter");
  h.check(lastRecord(h) === "close", `the record stays closed (last: ${lastRecord(h)})`);
  await again.quit();
}

const c: Case = {
  script: { resetMs: RESET_MS, rules: [limited(RESET_MS), { status: 200, text: "ok" }] },
  settings: { resumeAfterRestart: true },
  async run(h) {
    const [term, kill, abort] = await Promise.all([h.variant("sigterm"), h.variant("sigkill"), h.variant("abort-then-quit")]);
    await Promise.all([resumesOnce(term, "SIGTERM"), resumesOnce(kill, "SIGKILL"), abortThenQuit(abort)]);
  },
};

export default c;
