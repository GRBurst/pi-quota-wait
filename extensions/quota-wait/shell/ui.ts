// What a waiting session shows. Every session: a short status (the actor's
// roster shows it for children). A top-level session also says it in its
// mode's way: a widget in the TUI (a hold also hides the working indicator,
// the run is not working), a notification over RPC, a stderr line in print
// and JSON mode. Children write nothing else: their parent speaks for them.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Mode, WindowId } from "../core/events.ts";

export type View = { provider: string; window: WindowId; resetAt: number; wakeAt: number; now: number; mode: Mode };

const KEY = "quota-wait";
const WINDOW_NAMES: Record<WindowId, string> = { "5h": "5-hour", "7d": "7-day" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const two = (n: number): string => String(n).padStart(2, "0");
const hhmm = (d: Date): string => `${two(d.getHours())}:${two(d.getMinutes())}`;
const sameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();
const providerName = (p: string): string => p.charAt(0).toUpperCase() + p.slice(1);

function left(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(minutes / 60);
  return h > 0 ? `${h} h ${minutes % 60} min` : `${minutes} min`;
}

/** "⏳ 5h → 14:00" (local time; the weekday when not today), at most 40 characters. */
export function statusText(v: View): string {
  const wake = new Date(v.wakeAt);
  const day = sameDay(wake, new Date(v.now)) ? "" : `${DAYS[wake.getDay()]} `;
  return `⏳ ${v.window} → ${day}${hhmm(wake)}`;
}

const limit = (v: View): string => `${providerName(v.provider)} ${WINDOW_NAMES[v.window]} limit`;
const resuming = (v: View): string => {
  const wake = new Date(v.wakeAt);
  return `resuming at ${hhmm(wake)}:${two(wake.getSeconds())} (${left(v.wakeAt - v.now)})`;
};

export function widgetLines(v: View): string[] {
  return [`${limit(v)} reached; ${resuming(v)}. ${v.mode === "hold" ? "Esc cancels." : "Type to cancel."}`];
}

export function noticeText(phase: "start" | "end", v: View, outcome?: "resumed" | "cancelled"): string {
  if (phase === "start") return `quota-wait: ${limit(v)} reached; ${resuming(v)}.`;
  return outcome === "resumed" ? `quota-wait: ${limit(v)} reset; resuming.` : `quota-wait: wait for the ${limit(v)} cancelled.`;
}

export type Shown = { update(v: View): void; clear(outcome: "resumed" | "cancelled"): void };

export function showWait(ctx: ExtensionContext, isChild: boolean, v: View, stderr: (line: string) => void): Shown {
  const ui = ctx.ui;
  const topLevel = !isChild;
  const tui = topLevel && ctx.mode === "tui";
  const hides = tui && v.mode === "hold";
  let view = v;
  const say = (line: string): void => {
    if (!topLevel) return;
    if (ctx.mode === "rpc") ui.notify(line, "info");
    else if (ctx.mode === "print" || ctx.mode === "json") stderr(line);
  };
  const draw = (): void => {
    ui.setStatus(KEY, statusText(view));
    if (tui) ui.setWidget(KEY, widgetLines(view));
  };
  draw();
  if (hides) ui.setWorkingIndicator({ frames: [] });
  say(noticeText("start", view));
  return {
    update(next) {
      view = next;
      draw();
    },
    clear(outcome) {
      ui.setStatus(KEY, undefined);
      if (tui) ui.setWidget(KEY, undefined);
      if (hides) ui.setWorkingIndicator();
      say(noticeText("end", view, outcome));
    },
  };
}
