import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropic } from "../extensions/quota-wait/core/adapters/anthropic.ts";
import { DEFAULTS } from "../extensions/quota-wait/core/settings.ts";
import { probeUsage } from "../extensions/quota-wait/shell/probe.ts";
import { createRuntime } from "../extensions/quota-wait/shell/process.ts";
import { fakeClock, START } from "./fake-clock.ts";

const PAYLOAD = { five_hour: { utilization: 100, resets_at: "2026-11-26T23:00:00Z" }, seven_day: { utilization: 47, resets_at: "2026-11-30T00:00:00Z" } };

type Call = { url: string; init: RequestInit };
// A fetch that answers with `respond`, recording each call.
function fakeFetch(respond: (call: Call) => Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  };
  return { fetch: f as typeof fetch, calls };
}
const json = (body: unknown, status = 200): Promise<Response> => Promise.resolve(new Response(JSON.stringify(body), { status }));
// Never answers; rejects when the request is aborted.
const hang = (call: Call): Promise<Response> =>
  new Promise((_, reject) => call.init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));

test("request: the usage endpoint with the bearer token and the oauth beta", async () => {
  const f = fakeFetch(() => json(PAYLOAD));
  const readings = await probeUsage(anthropic, "t", f.fetch, START);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.url, "https://api.anthropic.com/api/oauth/usage");
  assert.deepEqual(f.calls[0]!.init.headers, { authorization: "Bearer t", "anthropic-beta": "oauth-2025-04-20" });
  assert.notEqual(readings, "failed");
  assert.deepEqual(readings, anthropic.usage!.parse(PAYLOAD, START));
});

test("probe failure skips: rejection, 429, non-JSON and a 5 s timeout fail", async () => {
  const cases: [string, (call: Call) => Promise<Response>][] = [
    ["rejected", () => Promise.reject(new Error("offline"))],
    ["429", () => json({ error: "rate_limit" }, 429)],
    ["non-JSON", () => Promise.resolve(new Response("<html>", { status: 200 }))],
  ];
  for (const [name, respond] of cases) {
    assert.equal(await probeUsage(anthropic, "t", fakeFetch(respond).fetch, START), "failed", name);
  }
  const clock = fakeClock();
  let result: unknown;
  void probeUsage(anthropic, "t", fakeFetch(hang).fetch, START, { clock }).then((r) => (result = r));
  await clock.advance(4999);
  assert.equal(result, undefined);
  await clock.advance(1);
  assert.equal(result, "failed");
});

test("single flight: failures within one probe share one fetch; an older probe is not reused", async () => {
  const clock = fakeClock();
  let answer: ((r: Response) => void) | undefined;
  const f = fakeFetch(() => new Promise((resolve) => (answer = resolve)));
  const rt = createRuntime({ clock, agentDir: "/a", fetch: f.fetch, readFile: () => undefined }, { ...DEFAULTS, enabled: true });
  const token = async (): Promise<string | undefined> => "t";
  const a = rt.probe("anthropic", START, token);
  const b = rt.probe("anthropic", START, token);
  await clock.advance(10);
  assert.equal(f.calls.length, 1);
  const c = rt.probe("anthropic", START + 5, token);
  await clock.advance(10);
  assert.equal(f.calls.length, 2, "a probe started before the failure is not shared");
  answer!(new Response(JSON.stringify(PAYLOAD)));
  assert.deepEqual(await c, anthropic.usage!.parse(PAYLOAD, START + 10));
  void a;
  void b;
});

test("no token: failed without a request", async () => {
  const f = fakeFetch(() => json(PAYLOAD));
  const rt = createRuntime({ clock: fakeClock(), agentDir: "/a", fetch: f.fetch, readFile: () => undefined }, { ...DEFAULTS, enabled: true });
  assert.equal(await rt.probe("anthropic", START, async () => undefined), "failed");
  assert.equal(f.calls.length, 0);
});
