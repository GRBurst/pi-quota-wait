import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULTS } from "../extensions/quota-wait/core/settings.ts";

// The documents consumers read stay in step with the code they describe.
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("README points to the event and settings documents", () => {
  const readme = read("README.md");
  for (const doc of ["docs/events.md", "docs/settings.md"]) assert.ok(readme.includes(`(${doc})`), `README.md does not link ${doc}`);
});

test("docs/settings.md has a row for every key, with its default", () => {
  const doc = read("docs/settings.md");
  for (const [key, value] of Object.entries(DEFAULTS)) {
    const row = `| \`${key}\` | \`${JSON.stringify(value)}\` |`;
    assert.ok(doc.includes(row), `docs/settings.md lacks the row ${row}`);
  }
});

test("docs/events.md quotes the contract as core/events.ts declares it", () => {
  const source = read("extensions/quota-wait/core/events.ts");
  const from = source.indexOf("export const CHANNEL");
  const to = source.indexOf("\n}\n", source.indexOf("export interface QuotaWaitRegistryV1")) + 2;
  assert.ok(from >= 0 && to > from);
  assert.ok(read("docs/events.md").includes(source.slice(from, to)), "docs/events.md does not quote core/events.ts verbatim");
});
