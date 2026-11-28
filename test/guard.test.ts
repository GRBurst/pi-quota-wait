// The entry point: pi loads index.ts's default export. It registers nothing
// but the single-copy guard's hooks until session_start, a second copy of
// quota-wait in the same session stays inert, and the registry appears only
// once a session started with quota-wait enabled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { guardSingleCopy } from "../extensions/quota-wait/core/runtime-guard.ts";
import { install } from "../extensions/quota-wait/shell/session.ts";
import { fakeSession } from "./fake-pi.ts";
import { events, failTurn, kit, MODEL } from "./session-kit.ts";

// The tests have no node_modules: pi's one value import, getAgentDir, comes
// from a stand-in that answers the directory the test sets.
const g = globalThis as { __quotaWaitTestAgentDir?: string; __quotaWait_v1?: unknown; __quotaWait_internal_v1?: unknown };
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@earendil-works/pi-coding-agent"
      ? {
          url: `data:text/javascript,${encodeURIComponent("export const getAgentDir = () => globalThis.__quotaWaitTestAgentDir;")}`,
          shortCircuit: true,
        }
      : next(specifier, context),
});
const { default: quotaWait } = (await import("../extensions/quota-wait/index.ts")) as {
  default: (pi: unknown) => void;
};

const agentDir = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
/** A fresh process as far as quota-wait can tell: no settings read, no runtime, no registry. */
const freshProcess = (dir: string): void => {
  delete g.__quotaWait_v1;
  delete g.__quotaWait_internal_v1;
  g.__quotaWaitTestAgentDir = dir;
};
const session = () => fakeSession({ sessionId: "s1", model: { provider: "anthropic", id: MODEL } });

test("nothing registered before session_start", async () => {
  freshProcess(agentDir("agent-on"));
  const s = session();
  quotaWait(s.pi);
  assert.deepEqual(s.hooks().sort(), ["session_shutdown", "session_start"]);
  assert.equal(s.commands.size, 0);
  assert.equal(g.__quotaWait_v1, undefined);
  await s.fire("session_start", { reason: "startup" });
  assert.ok(s.hooks().includes("turn_end"));
  assert.ok(s.commands.has("quota-wait"));
  await s.dispose();
});

test("second copy does nothing", async () => {
  freshProcess(agentDir("agent-on"));
  const k = kit();
  const s = session();
  guardSingleCopy(s.pi, "quota-wait", "/elsewhere/quota-wait/index.ts", (p) => install(p, k.deps));
  quotaWait(s.pi);
  await s.fire("session_start", { reason: "startup" });
  await failTurn(s);
  assert.deepEqual(
    events(s).map((e) => e.type),
    ["start"],
  );
  const warnings = s.ui.calls.filter(([m, , level]) => m === "notify" && level === "warning").map(([, text]) => String(text));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith("quota-wait: loaded twice (/elsewhere/quota-wait/index.ts and "), warnings[0]);
  await s.dispose();
});

test("registry absent while off", async () => {
  for (const dir of [agentDir("absent"), agentDir("agent-off")]) {
    freshProcess(dir);
    const s = session();
    quotaWait(s.pi);
    await s.fire("session_start", { reason: "startup" });
    assert.equal(g.__quotaWait_v1, undefined, dir);
    await s.dispose();
  }
  freshProcess(agentDir("agent-on"));
  const s = session();
  quotaWait(s.pi);
  await s.fire("session_start", { reason: "startup" });
  assert.notEqual(g.__quotaWait_v1, undefined);
  await s.dispose();
});

test("runtime-guard channel line verbatim", () => {
  const source = readFileSync(new URL("../extensions/quota-wait/core/runtime-guard.ts", import.meta.url), "utf8");
  assert.ok(source.split("\n").includes('const CHANNEL = "pi-economics:claim:v1";'));
});
