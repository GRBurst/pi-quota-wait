// NOTICE credits every piece adapted from another project, with its licence:
// each source file that says it adapts pi-session-hud is named there, with
// the files of pi-session-hud it adapts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const notice = readFileSync(`${root}NOTICE`, "utf8");
const sources = readdirSync(`${root}extensions`, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".ts"))
  .map((f) => `extensions/${f}`);
const HUD = "@tmustier/pi-session-hud 0.9.0";

// The credit comment: from the line naming pi-session-hud to the one pointing at NOTICE.
function creditOf(file: string): string | undefined {
  const lines = readFileSync(`${root}${file}`, "utf8").split("\n");
  const from = lines.findIndex((l) => l.includes("pi-session-hud"));
  if (from < 0) return undefined;
  const to = lines.findIndex((l, i) => i >= from && l.includes("see NOTICE"));
  assert.ok(to >= from, `${file}: the credit ends with "see NOTICE"`);
  return lines.slice(from, to + 1).join("\n");
}

test("NOTICE names each file that adapts pi-session-hud and what it adapts", () => {
  const credited = sources.filter((f) => creditOf(f) !== undefined);
  assert.ok(credited.length > 0);
  for (const file of credited) {
    assert.ok(notice.includes(file), `NOTICE names ${file}`);
    const adapted = creditOf(file)!.match(/[a-z][a-z-]*\.ts\b/g) ?? [];
    assert.ok(adapted.length > 0, `${file} names the file it adapts`);
    for (const hud of adapted) assert.ok(notice.includes(hud), `NOTICE names ${hud} for ${file}`);
  }
});

test("the adaptations of pi-session-hud are credited", () => {
  const ADAPTED: [string, string][] = [
    ["extensions/quota-wait/core/adapters/anthropic.ts", "subscription-usage.ts"],
    ["extensions/quota-wait/shell/probe.ts", "subscription-usage.ts"],
    ["extensions/quota-wait/core/classify.ts", "rate-limit-retry.ts"],
    ["extensions/quota-wait/shell/session.ts", "rate-limit-retry.ts"],
  ];
  for (const [file, hud] of ADAPTED) {
    const credit = creditOf(file);
    assert.ok(credit?.includes(hud), `${file} credits ${HUD}'s ${hud}`);
    assert.ok(notice.includes(file), `NOTICE names ${file}`);
  }
  for (const name of ["isRateLimitFailure", "fetchAnthropicSubscriptionUsage", "rate-limit-retry.ts"]) {
    assert.ok(notice.includes(name), `NOTICE names ${name}`);
  }
});

test("NOTICE carries the licence of pi-session-hud", () => {
  const lines = notice.split("\n");
  assert.ok(lines.includes(`## ${HUD}`));
  assert.ok(lines.includes("Copyright (c) 2026 Thomas Mustier"));
  assert.ok(lines.includes("MIT License"));
  assert.ok(notice.includes("THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND"));
});
