import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompletionItem } from "../extensions/quota-wait/core/completions.ts";
import type { FakeSession } from "./fake-pi.ts";
import { events, failTurn, kit, open, RESET, settled } from "./session-kit.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const lastNotice = (s: FakeSession): unknown[] => s.ui.calls.filter(([m]) => m === "notify").at(-1)!.slice(1);

/** What pi's editor is offered for the command's argument, as the extension registered it. */
function offered(s: FakeSession, prefix: string): CompletionItem[] | null {
  const completions = s.commands.get("quota-wait")!.getArgumentCompletions;
  assert.ok(completions, "quota-wait registers no argument completions");
  return completions(prefix);
}

const CANCEL: CompletionItem[] = [{ value: "cancel", label: "cancel", description: "end every wait in this process" }];

test("command status and cancel", async () => {
  const k = kit();
  const s = await open(k);
  const other = await open(k, { sessionId: "s2" });
  const { turn } = await failTurn(s);

  await other.command("quota-wait");
  const [text, level] = lastNotice(other);
  assert.equal(level, "info");
  const lines = String(text).split("\n");
  const wait = lines.find((l) => l.includes("s1"));
  assert.ok(wait, String(text));
  for (const part of ["5h", `reset ${iso(RESET)}`, `wake ${iso(RESET)}`, "lead", "hold"]) assert.ok(wait.includes(part), `${part} in ${wait}`);
  const episode = lines.find((l) => l.includes("anthropic") && l.includes("armed"));
  assert.ok(episode, String(text));

  await other.command("quota-wait", "cancel");
  assert.deepEqual(k.rt.registry.waits(), []);
  assert.deepEqual(lastNotice(other), ["quota-wait: cancelled 1 wait", "info"]);
  assert.equal(await settled(turn), true);
  assert.equal(events(s).at(-1)?.type === "end" && events(s).at(-1)?.type, "end");
});

test("command with nothing waiting", async () => {
  const k = kit();
  const s = await open(k);
  await s.command("quota-wait");
  assert.deepEqual(lastNotice(s), ["quota-wait: nothing waiting", "info"]);
});

test("command while off", async () => {
  const k = kit({ enabled: false });
  const s = await open(k);
  await s.command("quota-wait", "cancel");
  assert.deepEqual(lastNotice(s), ["quota-wait: off (enable it in quota-wait/settings.json of the agent dir)", "info"]);
});

test("the command's argument is offered to the editor", async () => {
  const s = await open(kit());
  assert.deepEqual(offered(s, ""), CANCEL);
  assert.deepEqual(offered(s, "   "), CANCEL);
  assert.deepEqual(offered(s, "c"), CANCEL);
  assert.deepEqual(offered(s, "CANCEL"), CANCEL);
});

test("the command's argument offers nothing past cancel", async () => {
  const s = await open(kit());
  assert.equal(offered(s, "cancel "), null);
  assert.equal(offered(s, "status"), null);
});
