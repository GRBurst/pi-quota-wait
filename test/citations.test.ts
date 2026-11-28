import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The repository is public: its files cite nothing that lives outside it (no
// requirement ids, no design or plan revisions, no review findings). Scanned:
// every regular file of the tree except git's and the build's own leftovers.
const root = fileURLToPath(new URL("../", import.meta.url));
const SKIP_DIRS = new Set([".git", ".worktrees", "node_modules"]);
const SKIP_FILES = new Set(["flake.lock", "package-lock.json", "citations.test.ts"]);
const CITATION = [/\bR\d+(\.[a-z])?\b/, /\bspec\b/i, /\bdesign r\d/i, /\bplan r\d/i, /\bQW\d/, /\breview\b/i, /\((?:[LMmn]\d+)\)/];

const isTracked = (f: string): boolean => {
  const parts = f.split("/");
  return !parts.some((p) => SKIP_DIRS.has(p) || p.startsWith("result")) && !SKIP_FILES.has(parts[parts.length - 1]!);
};

test("the tree cites no internal document", () => {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => isTracked(f) && lstatSync(`${root}${f}`).isFile());
  assert.ok(files.length > 10);
  for (const f of files) {
    const text = readFileSync(`${root}${f}`, "utf8");
    for (const re of CITATION) assert.equal(re.test(text), false, `${f} cites ${re}`);
  }
});
