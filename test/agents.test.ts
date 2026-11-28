import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// AGENTS.md's layout names every source file: by its path below core/ or
// shell/ (`adapters/anthropic.ts`), or by its name at the top (`index.ts`).
const extension = fileURLToPath(new URL("../extensions/quota-wait/", import.meta.url));
const agents = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");

test("AGENTS.md names every source file", () => {
  const files = readdirSync(extension, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length > 10);
  for (const f of files) {
    const name = f.replace(/^(core|shell)\//, "");
    assert.ok(agents.includes(`\`${name}\``), `AGENTS.md does not name ${f}`);
  }
});
