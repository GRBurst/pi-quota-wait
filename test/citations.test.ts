import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The repository is public: its files cite nothing that lives outside it (no
// requirement ids, no design or plan revisions, no review findings).
const root = fileURLToPath(new URL("../", import.meta.url));
const SKIP = new Set(["flake.lock", "package-lock.json", "citations.test.ts"]);
const CITATION = [/\bR\d+(\.[a-z])?\b/, /\bspec\b/i, /\bdesign r\d/i, /\bplan r\d/i, /\bQW\d/, /\breview\b/i, /\((?:[LMmn]\d+)\)/];

test("tracked files cite no internal document", () => {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
    (f) => statSync(`${root}${f}`).isFile() && !f.split("/").includes(".git") && !f.split("/").includes("node_modules") && !SKIP.has(f.split("/").pop()!),
  );
  assert.ok(files.length > 10);
  for (const f of files) {
    const text = readFileSync(`${root}${f}`, "utf8");
    for (const re of CITATION) assert.equal(re.test(text), false, `${f} cites ${re}`);
  }
});
