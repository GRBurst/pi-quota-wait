// A fake Anthropic Messages API on localhost for the end-to-end cases. Every
// POST to /v1/messages gets the answer of the script's first matching rule and
// leaves one line in the request log. Times are relative to the first request
// (pi's start-up time varies, a case's timeline does not);
// "$RESET" in a header value stands for the script's reset in Unix seconds,
// "$LATER" for four days after the first request.
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";

export type Rule = {
  /** The rule applies from this many ms after the first request (default 0) … */
  fromMs?: number;
  /** … until this many ms after it (default: forever). */
  untilMs?: number;
  /** … to a request whose user messages contain this text … */
  matchUser?: string;
  /** … and whose last user message contains this one. */
  matchLastUser?: string;
  status: number;
  headers?: Record<string, string>;
  /** The answer waits this long. */
  delayMs?: number;
} & (
  | { error: { type: string; message: string } }
  | { text: string }
  | { tool: { name: string; input: Record<string, unknown> } }
);

export type Script = {
  /** The window's reset, in ms after the first request (rounded up to the second). */
  resetMs: number;
  rules: readonly Rule[];
};

/** One request, as the cases read it. */
export type Logged = {
  /** ms after the first request */
  at: number;
  n: number;
  messages: number;
  lastUser: string;
  /** Every user message's text, in order. */
  users: string[];
  /** The body's keys but messages, system and tools (model, thread, …). */
  extra: Record<string, unknown>;
};

export type Fake = {
  port: number;
  /** ms since the first request (-1 before it): the cases' clock. */
  elapsed(): number;
  requests(): Logged[];
  close(): Promise<void>;
};

type Block = { type?: string; text?: string; content?: unknown };
type Message = { role?: string; content?: string | Block[] };

// A user message's text: its text blocks, and the text of its tool results.
const textOf = (content: Message["content"]): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b.type === "text" ? (b.text ?? "") : b.type === "tool_result" ? textOf(b.content as Message["content"]) : ""))
    .filter((t) => t !== "")
    .join("\n");
};

const read = async (req: IncomingMessage): Promise<string> => {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s;
};

const sse = (events: readonly [string, unknown][]): string => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

// A whole streamed answer: one text or one tool call, then end of turn.
function stream(rule: Extract<Rule, { text: string } | { tool: unknown }>, model: string, n: number): string {
  const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const start = { type: "message_start", message: { id: `msg_e2e_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } };
  const block =
    "text" in rule
      ? [
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: rule.text } }],
        ]
      : [
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_e2e_${n}`, name: rule.tool.name, input: {} } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(rule.tool.input) } }],
        ];
  const stop = "text" in rule ? "end_turn" : "tool_use";
  return sse([
    ["message_start", start],
    ...(block as [string, unknown][]),
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", { type: "message_stop" }],
  ]);
}

export function serve(script: Script, logFile: string): Promise<Fake> {
  let start: number | undefined;
  const fill = (v: string, origin: number): string =>
    v.replaceAll("$RESET", String(Math.ceil((origin + script.resetMs) / 1000))).replaceAll("$LATER", String(Math.ceil(origin / 1000) + 4 * 24 * 3600));
  const log: Logged[] = [];
  const server: Server = createServer(async (req, res) => {
    const body = await read(req);
    if (req.method !== "POST" || !(req.url ?? "").startsWith("/v1/messages")) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "e2e: not served" } }));
      return;
    }
    const origin = (start ??= Date.now());
    const at = Date.now() - origin;
    const parsed = JSON.parse(body) as { messages?: Message[]; model?: string } & Record<string, unknown>;
    const messages = parsed.messages ?? [];
    const users = messages.filter((m) => m.role === "user").map((m) => textOf(m.content));
    const { messages: _m, system: _s, tools: _t, ...extra } = parsed;
    const entry: Logged = { at, n: log.length + 1, messages: messages.length, lastUser: users.at(-1) ?? "", users, extra };
    log.push(entry);
    appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
    const rule = script.rules.find(
      (r) => at >= (r.fromMs ?? 0) && (r.untilMs === undefined || at < r.untilMs) && (r.matchUser === undefined || users.some((u) => u.includes(r.matchUser as string))) &&
        (r.matchLastUser === undefined || entry.lastUser.includes(r.matchLastUser)),
    );
    if (rule === undefined) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: "e2e: no rule matches" } }));
      return;
    }
    if (rule.delayMs !== undefined) await new Promise((r) => setTimeout(r, rule.delayMs));
    const headers = Object.fromEntries(Object.entries(rule.headers ?? {}).map(([k, v]) => [k, fill(v, origin)]));
    if ("error" in rule) {
      res.writeHead(rule.status, { "content-type": "application/json", ...headers }).end(JSON.stringify({ type: "error", error: rule.error }));
      return;
    }
    res.writeHead(rule.status, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers }).end(stream(rule, String(parsed.model ?? ""), entry.n));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        requests: () => [...log],
        elapsed: () => (start === undefined ? -1 : Date.now() - start),
        close: () => new Promise((r) => {
          server.closeAllConnections();
          server.close(() => r());
        }),
      });
    });
  });
}

/** The 429 of a used-up five-hour window (the shape of test/fixtures/anthropic-429-5h.json), reset at "$RESET". */
export const LIMITED_5H: Record<string, string> = {
  "request-id": "req_e2e",
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-5h-status": "rejected",
  "anthropic-ratelimit-unified-5h-utilization": "1.0",
  "anthropic-ratelimit-unified-5h-reset": "$RESET",
  "anthropic-ratelimit-unified-7d-status": "allowed",
  "anthropic-ratelimit-unified-7d-utilization": "0.47",
  "anthropic-ratelimit-unified-7d-reset": "$LATER",
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
  "anthropic-ratelimit-unified-reset": "$RESET",
  "anthropic-ratelimit-unified-fallback-percentage": "0.5",
  "anthropic-ratelimit-unified-overage-status": "rejected",
  "anthropic-ratelimit-unified-overage-reset": "$LATER",
};

/** The used-up five-hour window's 429 until `untilMs`, with `message` as its error text (by default one pi retries). */
export const limited = (untilMs: number, message = "This request would exceed your account's rate limit. Please try again later."): Rule => ({
  untilMs,
  status: 429,
  headers: LIMITED_5H,
  error: { type: "rate_limit_error", message },
});
