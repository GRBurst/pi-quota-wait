// The cases' window into quota-wait: every event on the session bus, one JSON
// line each, appended to $QW_EVENTS.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function probe(pi: ExtensionAPI): void {
  const file = process.env.QW_EVENTS;
  if (file === undefined || file === "") return;
  pi.events.on("quota-wait:v1", (e) => appendFileSync(file, `${JSON.stringify(e)}\n`));
}
