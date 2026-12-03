// What a case gets: a fresh agent dir with quota-wait's settings, the fake
// server, pi to run (print or RPC mode), and readers for what came out (the
// events, the requests, the session file). A case states its expectations with
// `check`; the run passes iff every one holds.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve, type Fake, type Logged, type Script } from "./fake-anthropic.ts";

/** A built-in Anthropic model of the pinned pi. */
export const MODEL = "claude-haiku-4-5";

export const EXTENSION = fileURLToPath(new URL("../extensions/quota-wait/index.ts", import.meta.url));
export const PROBE = fileURLToPath(new URL("./probe-ext.ts", import.meta.url));

export type Case = {
  script: Script;
  /** quota-wait's settings beyond enabled, marginMs 0 and jitterMs [0, 200]. */
  settings?: Record<string, unknown>;
  /** pi's settings.json in the agent dir. */
  piSettings?: Record<string, unknown>;
  /** models.json fields of the anthropic provider beyond its baseUrl. */
  provider?: Record<string, unknown>;
  /** More JSON files of the agent dir, by path. */
  files?: Record<string, unknown>;
  run(h: Harness): Promise<void>;
};

/** A quota-wait event as the probe wrote it. */
export type Event = { type: string; [k: string]: unknown };
/** A footer status a session set (`text` undefined: cleared). */
export type Status = { session: string; key: string; text?: string };
/** A session file entry. */
export type Entry = { type: string; customType?: string; data?: { op?: string; waitId?: string }; message?: { role?: string; stopReason?: string; content?: unknown } };

export type Ran = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const readLines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as T)
    : [];

/** pi in RPC mode: JSON commands in, JSON lines out. */
export class Rpc {
  readonly lines: Record<string, unknown>[] = [];
  /** When each line arrived (Date.now()). */
  readonly arrived: number[] = [];
  stderr = "";
  readonly exited: Promise<Ran>;
  private stdout = "";
  readonly child: ChildProcessWithoutNullStreams;
  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      this.stdout += d;
      let i: number;
      while ((i = this.stdout.indexOf("\n")) >= 0) {
        const line = this.stdout.slice(0, i).trim();
        this.stdout = this.stdout.slice(i + 1);
        if (line === "") continue;
        try {
          this.lines.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          this.lines.push({ type: "unparsed", line });
        }
        this.arrived.push(Date.now());
      }
    });
    child.stderr.on("data", (d: string) => void (this.stderr += d));
    this.exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout: "", stderr: this.stderr })));
  }
  send(command: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }
  has(pred: (l: Record<string, unknown>) => boolean): boolean {
    return this.lines.some(pred);
  }
  /** pi sent `signal`, killed after `timeoutMs`. */
  async kill(signal: NodeJS.Signals, timeoutMs = 15_000): Promise<Ran> {
    this.child.kill(signal);
    const timer = setTimeout(() => this.child.kill("SIGKILL"), timeoutMs);
    const r = await this.exited;
    clearTimeout(timer);
    return r;
  }
  /** stdin closed (pi shuts down in order), killed after `timeoutMs`. */
  async quit(timeoutMs = 15_000): Promise<Ran> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), timeoutMs);
    const r = await this.exited;
    clearTimeout(timer);
    return r;
  }
}

export class Harness {
  readonly agentDir: string;
  readonly sessions: string;
  readonly work: string;
  readonly eventsFile: string;
  readonly requestsFile: string;
  readonly statusFile: string;
  readonly failures: string[] = [];
  readonly notes: string[] = [];
  readonly dir: string;
  readonly fake: Fake;
  readonly pi: string;
  private readonly children: ChildProcessWithoutNullStreams[] = [];
  private readonly rpcs: Rpc[] = [];
  private readonly variants: { name: string; h: Harness }[] = [];
  private setupOf?: { c: Case; enabled: boolean };

  constructor(dir: string, fake: Fake, pi: string) {
    this.dir = dir;
    this.fake = fake;
    this.pi = pi;
    this.agentDir = join(dir, "agent");
    this.sessions = join(dir, "sessions");
    this.work = join(dir, "work");
    this.eventsFile = join(dir, "events.jsonl");
    this.requestsFile = join(dir, "requests.jsonl");
    this.statusFile = join(dir, "status.jsonl");
  }

  /** The agent dir: OAuth credentials, the fake server, pi's and quota-wait's settings. */
  setup(c: Case, enabled: boolean): void {
    this.setupOf = { c, enabled };
    for (const d of [this.agentDir, this.sessions, this.work, join(this.dir, "home"), join(this.agentDir, "quota-wait")]) mkdirSync(d, { recursive: true });
    const json = (file: string, v: unknown): void => writeFileSync(join(this.agentDir, file), `${JSON.stringify(v, null, 2)}\n`);
    json("auth.json", { anthropic: { type: "oauth", access: "sk-ant-oat01-e2e", refresh: "r", expires: 4102444800000 } });
    json("models.json", { providers: { anthropic: { baseUrl: `http://localhost:${this.fake.port}`, ...c.provider } } });
    json("quota-wait/settings.json", { enabled, marginMs: 0, jitterMs: [0, 200], ...c.settings });
    if (c.piSettings !== undefined) json("settings.json", c.piSettings);
    for (const [file, v] of Object.entries(c.files ?? {})) {
      mkdirSync(dirname(join(this.agentDir, file)), { recursive: true });
      json(file, v);
    }
  }

  private env(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH,
      HOME: join(this.dir, "home"),
      TMPDIR: this.dir,
      PI_CODING_AGENT_DIR: this.agentDir,
      PI_OFFLINE: "1",
      QW_EVENTS: this.eventsFile,
      QW_STATUS: this.statusFile,
    };
  }

  /** pi's arguments with quota-wait and the probe (after `before`), nothing else discovered. */
  args(rest: readonly string[], before: readonly string[] = []): string[] {
    const ext = [...before, EXTENSION, PROBE].flatMap((e) => ["-e", e]);
    const quiet = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-mcp"];
    return ["--model", `anthropic/${MODEL}`, ...quiet, ...ext, "--session-dir", this.sessions, ...rest];
  }

  private spawn(args: readonly string[]): ChildProcessWithoutNullStreams {
    const child = spawn(this.pi, args, { cwd: this.work, env: this.env(), stdio: ["pipe", "pipe", "pipe"] });
    this.children.push(child);
    return child;
  }

  /** pi -p: runs the prompt to the end (killed after `timeoutMs`). */
  print(prompt: string, timeoutMs = 120_000): Promise<Ran> {
    const child = this.spawn(this.args(["-p", prompt]));
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => void (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => void (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    return new Promise((resolve) =>
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      }),
    );
  }

  /** pi --mode rpc, with more arguments (e.g. --session <file>). */
  rpc(rest: readonly string[] = [], before: readonly string[] = []): Rpc {
    const r = new Rpc(this.spawn(this.args(["--mode", "rpc", ...rest], before)));
    this.rpcs.push(r);
    return r;
  }

  /** The last lines each RPC pi wrote to stderr, this harness's and its variants'. */
  stderrTails(lines = 5): string[] {
    const own = this.rpcs.flatMap((r, i) => (r.stderr.trim() === "" ? [] : [`pi #${i + 1}: ${r.stderr.trim().split("\n").slice(-lines).join(" | ")}`]));
    return [...own, ...this.variants.flatMap(({ name, h }) => h.stderrTails(lines).map((s) => `[${name}] ${s}`))];
  }

  events(): Event[] {
    return readLines<Event>(this.eventsFile);
  }

  /** The footer statuses every session set, as the probe saw them. */
  statuses(): Status[] {
    return readLines<Status>(this.statusFile);
  }

  requests(): Logged[] {
    return this.fake.requests();
  }

  /** The session files of the session dir, oldest first. */
  sessionFiles(): string[] {
    const found: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".jsonl")) found.push(p);
      }
    };
    walk(this.sessions);
    return found.sort();
  }

  /** The entries of the one top-level session file. */
  entries(file = this.sessionFiles()[0]): Entry[] {
    return file === undefined ? [] : readLines<Entry>(file);
  }

  check(ok: boolean, what: string): boolean {
    (ok ? this.notes : this.failures).push(what);
    return ok;
  }

  /** Polls `pred` until it holds or `timeoutMs` passed; false on the timeout. */
  async until(pred: () => boolean, timeoutMs: number): Promise<boolean> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return true;
      await sleep(100);
    }
    return pred();
  }

  /**
   * A fresh agent dir and fake server under this harness, set up alike: one of
   * a case's scenarios run side by side. Its checks count as this harness's,
   * prefixed with `name`.
   */
  async variant(name: string): Promise<Harness> {
    const s = this.setupOf;
    if (s === undefined) throw new Error("a variant before the setup");
    const dir = join(this.dir, name);
    mkdirSync(dir, { recursive: true });
    const v = new Harness(dir, await serve(s.c.script, join(dir, "requests.jsonl")), this.pi);
    v.setup(s.c, s.enabled);
    this.variants.push({ name, h: v });
    return v;
  }

  /** Every pi this harness and its variants started, killed; the variants' servers closed and their checks taken over. */
  async stop(): Promise<void> {
    for (const c of this.children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    for (const { name, h } of this.variants) {
      await h.stop();
      await h.fake.close();
      this.notes.push(...h.notes.map((n) => `[${name}] ${n}`));
      this.failures.push(...h.failures.map((x) => `[${name}] ${x}`));
    }
  }
}

/** The record entries quota-wait left in a session, with their positions. */
export const records = (entries: readonly Entry[]): { i: number; op: string | undefined }[] =>
  entries.flatMap((e, i) => (e.type === "custom" && e.customType === "quota-wait-record" ? [{ i, op: e.data?.op }] : []));

/** The positions of the failed assistant turns of a session. */
export const failedTurns = (entries: readonly Entry[]): number[] =>
  entries.flatMap((e, i) => (e.type === "message" && e.message?.role === "assistant" && e.message.stopReason === "error" ? [i] : []));

/**
 * What every print-mode case that resumes holds: pi exits 0 with "ok", one
 * wait (from the failure's headers) that resumed, exactly two requests (the
 * failed one, and one after the reset: no retry of pi's own before it, no
 * second resend), and the last request without the failed turn.
 */
export function resumedOnce(h: Harness, r: Ran, resetMs: number): void {
  h.check(r.code === 0, `pi exits 0 (got ${r.code}${r.code === 0 ? "" : `: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}`})`);
  h.check(r.stdout.trim().endsWith("ok"), `the answer is "ok" (got ${JSON.stringify(r.stdout.trim().slice(-80))})`);
  const ev = h.events();
  h.check(ev.map((e) => e.type).join(",") === "start,end", `events start, end (got ${ev.map((e) => e.type).join(",") || "none"})`);
  h.check(ev[0]?.source === "failure-headers", "the start's source is the failure's headers");
  h.check(ev[1]?.outcome === "resumed", "the end resumed");
  const reqs = h.requests();
  h.check(reqs.length === 2 && (reqs[0]?.at ?? Infinity) < resetMs && (reqs[1]?.at ?? 0) >= resetMs, `two requests, the failed one and one after the reset (at ${reqs.map((q) => q.at).join(", ")})`);
  h.check(reqs.at(-1)?.messages === 1, `the last request has one message, the failed turn dropped (got ${reqs.at(-1)?.messages})`);
}
