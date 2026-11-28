import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadsOf, runtimeLoads } from "./source-imports.ts";

const extensions = fileURLToPath(new URL("../extensions/", import.meta.url));
const core = (name: string): string => `${extensions}quota-wait/core/${name}`;
const sourcesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => `${dir}${f}`);

test("scanner: only type-only statements are free", () => {
  const source = [
    'import type { A } from "a";',
    'import { type B } from "b";',
    'import C from "c";',
    'import "d";',
    'export { E } from "e";',
    'export type { F } from "f";',
    'export * from "g";',
    'const h = await import("h");',
    'import {',
    "  type I,",
    '} from "i";',
    'export const notAnImport = "j";',
  ].join("\n");
  assert.deepEqual(runtimeLoads(source).sort(), ["b", "c", "d", "e", "g", "h", "i"]);
  assert.deepEqual(
    loadsOf(source)
      .map((l) => l.specifier)
      .sort(),
    ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
  );
});

test("core files import nothing at runtime", () => {
  for (const file of [core("settings.ts"), core("events.ts")]) {
    assert.deepEqual(runtimeLoads(readFileSync(file, "utf8")), [], file);
  }
});

test("every source imports only node:*, relative paths or pi", () => {
  const allowed = (s: string): boolean =>
    s.startsWith("node:") || s.startsWith("./") || s.startsWith("../") || s === "@earendil-works/pi-coding-agent";
  const files = sourcesUnder(extensions);
  assert.ok(files.length > 0);
  for (const file of files) {
    for (const { specifier } of loadsOf(readFileSync(file, "utf8"))) {
      assert.ok(allowed(specifier), `${file} imports ${specifier}`);
    }
  }
});

// Code only: block and line comments are dropped before the word scan.
const codeOf = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");
const IMPURE = [
  "Date.now(",
  "new Date()",
  "performance.",
  "Math.random",
  "crypto",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "process",
  "globalThis",
  "fetch(",
];

test("the core is pure: relative runtime imports; no clock, randomness, process, timers or fetch", () => {
  const files = sourcesUnder(core(""));
  assert.ok(files.length >= 9, "the core's modules, adapters included");
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const specifier of runtimeLoads(source)) {
      assert.ok(specifier.startsWith("./") || specifier.startsWith("../"), `${file} imports ${specifier} at runtime`);
    }
    const code = codeOf(source);
    for (const word of IMPURE) assert.equal(code.includes(word), false, `${file} uses ${word}`);
  }
});
