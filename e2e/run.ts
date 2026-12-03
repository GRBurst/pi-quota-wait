// node --experimental-strip-types e2e/run.ts <case> [--disabled]
// Runs one case of e2e/cases against the real pi ($QW_PI) and the fake
// server; exits 0 iff every check of the case held. --disabled turns
// quota-wait off (its settings' enabled: false): a case must then fail.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "./fake-anthropic.ts";
import { Harness, type Case } from "./harness.ts";

const [name, flag] = process.argv.slice(2);
if (name === undefined || (flag !== undefined && flag !== "--disabled")) {
  console.error("usage: run.ts <case> [--disabled]");
  process.exit(2);
}
const disabled = flag === "--disabled";
const pi = process.env.QW_PI ?? "pi";
const c = ((await import(`./cases/${name}.ts`)) as { default: Case }).default;
const dir = mkdtempSync(join(tmpdir(), `qw-e2e-${name}-`));
const fake = await serve(c.script, join(dir, "requests.jsonl"));
const h = new Harness(dir, fake, pi);
h.setup(c, !disabled);
const label = `e2e ${name}${disabled ? " (quota-wait off)" : ""}`;
try {
  await c.run(h);
} catch (err) {
  h.failures.push(`the case threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
} finally {
  await h.stop();
  await fake.close();
}
for (const n of h.notes) console.log(`${label}: ok ${n}`);
for (const f of h.failures) console.log(`${label}: FAIL ${f}`);
if (h.failures.length > 0) {
  console.log(`${label}: events ${JSON.stringify(h.events())}`);
  for (const s of h.stderrTails()) console.log(`${label}: stderr ${s}`);
  console.log(`${label}: requests ${JSON.stringify(h.requests().map(({ at, n, messages, lastUser }) => ({ at, n, messages, lastUser })))}`);
  console.log(`${label}: files kept in ${dir}`);
  process.exit(1);
}
rmSync(dir, { recursive: true, force: true });
console.log(`${label}: passed`);
