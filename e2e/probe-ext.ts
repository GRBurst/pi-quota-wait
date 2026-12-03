// The cases' window into quota-wait: every event on the session bus, one JSON
// line each, appended to $QW_EVENTS; and every footer status the session's
// extensions set (what the actor's roster shows for a child), appended to
// $QW_STATUS. A session's extensions share one UI context, so wrapping its
// setStatus at session_start sees the others' calls too.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const line = (file: string | undefined, v: unknown): void => {
  if (file !== undefined && file !== "") appendFileSync(file, `${JSON.stringify(v)}\n`);
};

export default function probe(pi: ExtensionAPI): void {
  pi.events.on("quota-wait:v1", (e) => line(process.env.QW_EVENTS, e));
  pi.on("session_start", (_e, ctx) => {
    const ui = ctx.ui;
    const setStatus = ui.setStatus.bind(ui);
    const session = ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId();
    ui.setStatus = (key, text) => {
      line(process.env.QW_STATUS, { session, key, text });
      setStatus(key, text);
    };
  });
}
