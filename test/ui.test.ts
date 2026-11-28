import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { showWait, statusText, widgetLines, type View } from "../extensions/quota-wait/shell/ui.ts";
import { START } from "./fake-clock.ts";
import { fakeSession } from "./fake-pi.ts";
import { mulberry32 } from "./prng.ts";
import { failTurn, kit, MODEL, open, RESET } from "./session-kit.ts";

const CHILD = "/s/sessions/p/subagents/parent/child.jsonl";
const methods = (calls: [string, ...unknown[]][]): string[] => calls.map(([m]) => m);

async function holdAndRelease(mode: "tui" | "rpc" | "json" | "print", sessionFile?: string) {
  const k = kit();
  const s = await open(k, { mode, hasUI: mode === "tui" || mode === "rpc", ...(sessionFile ? { sessionFile } : {}) });
  const { turn } = await failTurn(s);
  const atStart = s.ui.calls.length;
  const stderrAtStart = k.stderr.length;
  await k.clock.advance(RESET - START);
  await turn;
  return { k, s, atStart, stderrAtStart };
}

test("ui per mode: tui hold", async () => {
  const { s, atStart } = await holdAndRelease("tui");
  const calls = s.ui.calls;
  assert.deepEqual(methods(calls), ["setStatus", "setWidget", "setWorkingIndicator", "setStatus", "setWidget", "setWorkingIndicator"]);
  assert.equal(atStart, 3);
  const [, key, status] = calls[0]!;
  assert.equal(key, "quota-wait");
  assert.ok(typeof status === "string" && status.startsWith("⏳ 5h → ") && status.length <= 40, String(status));
  const [, wkey, lines] = calls[1]!;
  assert.equal(wkey, "quota-wait");
  assert.ok(Array.isArray(lines) && String(lines.at(-1)).endsWith("Esc cancels."));
  assert.ok(String(lines.join(" ")).includes("Anthropic 5-hour limit"));
  assert.deepEqual(calls[2], ["setWorkingIndicator", { frames: [] }]);
  assert.deepEqual(calls.slice(3), [["setStatus", "quota-wait", undefined], ["setWidget", "quota-wait", undefined], ["setWorkingIndicator"]]);
});

test("ui per mode: tui restart waiter", () => {
  const s = fakeSession({ sessionId: "s1", model: { provider: "anthropic", id: MODEL } });
  const v: View = { provider: "anthropic", window: "5h", resetAt: RESET, wakeAt: RESET + 12_000, now: START, mode: "restart" };
  const lines: string[] = [];
  const shown = showWait(s.ctx as unknown as ExtensionContext, false, v, (l) => void lines.push(l));
  assert.deepEqual(methods(s.ui.calls), ["setStatus", "setWidget"]);
  assert.ok(String((s.ui.calls[1]![2] as string[]).at(-1)).endsWith("Type to cancel."));
  shown.clear("resumed");
  assert.deepEqual(methods(s.ui.calls), ["setStatus", "setWidget", "setStatus", "setWidget"]);
  assert.deepEqual(lines, []);
});

test("ui per mode: rpc", async () => {
  const { s, k } = await holdAndRelease("rpc");
  assert.deepEqual(methods(s.ui.calls), ["setStatus", "notify", "setStatus", "notify"]);
  assert.equal(s.ui.calls[3]![2], "info");
  assert.deepEqual(k.stderr, []);
});

for (const mode of ["print", "json"] as const) {
  test(`ui per mode: ${mode}`, async () => {
    const { s, k, stderrAtStart } = await holdAndRelease(mode);
    assert.deepEqual(methods(s.ui.calls), ["setStatus", "setStatus"]);
    assert.equal(stderrAtStart, 1);
    assert.equal(k.stderr.length, 2);
    assert.ok(k.stderr.every((l) => l.startsWith("quota-wait: ") && !l.includes("\n")));
  });
}

for (const mode of ["tui", "rpc", "json", "print"] as const) {
  test(`ui per mode: child in ${mode}: status only`, async () => {
    const { s, k } = await holdAndRelease(mode, CHILD);
    assert.deepEqual(methods(s.ui.calls), ["setStatus", "setStatus"]);
    assert.deepEqual(k.stderr, []);
  });
}

test("widget names the window, the wake time and what is left", () => {
  const wake = START + 72 * 60_000 + 12_000;
  const v: View = { provider: "anthropic", window: "5h", resetAt: wake - 12_000, wakeAt: wake, now: START, mode: "hold" };
  const d = new Date(wake);
  const hms = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
  assert.deepEqual(widgetLines(v), [`Anthropic 5-hour limit reached; resuming at ${hms} (1 h 12 min). Esc cancels.`]);
});

test("statusText stays within 40 characters (property)", () => {
  const rnd = mulberry32(7);
  for (let i = 0; i < 500; i++) {
    const now = START + Math.floor(rnd() * 365 * 86_400_000);
    const resetAt = now + Math.floor(rnd() * 23 * 3_600_000);
    for (const window of ["5h", "7d"] as const) {
      const s = statusText({ provider: "anthropic", window, resetAt, wakeAt: resetAt + 30_000, now, mode: "hold" });
      assert.ok(s.length <= 40 && s.startsWith(`⏳ ${window} → `), s);
    }
  }
});
