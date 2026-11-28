// What a source file loads, found by text: a test helper. Node's type stripping
// keeps `import { type X } from "m"` as a load of "m", so only `import type` and
// `export type` statements are free.
const IMPORT_FROM = /^[ \t]*import\b[^;'"]*?\bfrom\s*["']([^"']+)["']/gm;
const EXPORT_FROM = /^[ \t]*export\b[^;'"=]*?\bfrom\s*["']([^"']+)["']/gm;
const SIDE_EFFECT = /^[ \t]*import\s*["']([^"']+)["']/gm;
const DYNAMIC = /\b(?:import|require)\s*\(\s*["']([^"']+)["']/g;
const TYPE_ONLY = /^\s*(?:import|export)\s+type\b/;

export type Load = { specifier: string; typeOnly: boolean };

export function loadsOf(source: string): Load[] {
  const loads: Load[] = [];
  for (const re of [IMPORT_FROM, EXPORT_FROM]) {
    for (const m of source.matchAll(re)) loads.push({ specifier: m[1]!, typeOnly: TYPE_ONLY.test(m[0]) });
  }
  for (const re of [SIDE_EFFECT, DYNAMIC]) {
    for (const m of source.matchAll(re)) loads.push({ specifier: m[1]!, typeOnly: false });
  }
  return loads;
}

export const runtimeLoads = (source: string): string[] =>
  loadsOf(source)
    .filter((l) => !l.typeOnly)
    .map((l) => l.specifier);
