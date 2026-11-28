import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS } from "../extensions/quota-wait/core/settings.ts";
import { settingsOnce, type ProcessDeps } from "../extensions/quota-wait/shell/process.ts";
import { fakeClock } from "./fake-clock.ts";

// A settings file under the control of the test, counting its reads.
function file(text: string | undefined): { deps: ProcessDeps; reads: string[]; set(t: string | undefined): void } {
  let current = text;
  const reads: string[] = [];
  const deps: ProcessDeps = {
    clock: fakeClock(),
    agentDir: "/a",
    fetch: (() => Promise.reject(new Error("no fetch"))) as typeof fetch,
    readFile: (path) => {
      reads.push(path);
      return current;
    },
  };
  return { deps, reads, set: (t) => (current = t) };
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__quotaWait_internal_v1;
});

test("settings read once per process: a later change is not seen", () => {
  const f = file('{"enabled": true}');
  const warnings: string[] = [];
  const first = settingsOnce(f.deps, (m) => warnings.push(m));
  f.set('{"enabled": false}');
  const second = settingsOnce(f.deps, (m) => warnings.push(m));
  assert.deepEqual(f.reads, ["/a/quota-wait/settings.json"]);
  assert.deepEqual(first, { ok: true, settings: { ...DEFAULTS, enabled: true } });
  assert.equal(second, first);
  assert.deepEqual(warnings, []);
});

test("invalid settings warn once", () => {
  for (const text of ["{not json", '{"maxWait": 1}']) {
    delete (globalThis as Record<string, unknown>).__quotaWait_internal_v1;
    const f = file(text);
    const warnings: string[] = [];
    const a = settingsOnce(f.deps, (m) => warnings.push(m));
    const b = settingsOnce(f.deps, (m) => warnings.push(m));
    assert.equal(a.ok, false, text);
    assert.equal(b, a);
    assert.equal(warnings.length, 1, text);
    assert.ok(warnings[0]!.startsWith("quota-wait: settings ignored: "), warnings[0]);
  }
});

test("an unreadable file is ignored with a warning", () => {
  const f = file(undefined);
  f.deps.readFile = () => {
    throw new Error("EACCES");
  };
  const warnings: string[] = [];
  assert.equal(settingsOnce(f.deps, (m) => warnings.push(m)).ok, false);
  assert.equal(warnings.length, 1);
});

test("a missing file is the defaults, without a warning", () => {
  const f = file(undefined);
  const warnings: string[] = [];
  assert.deepEqual(settingsOnce(f.deps, (m) => warnings.push(m)), { ok: true, settings: DEFAULTS });
  assert.deepEqual(warnings, []);
});
