// The restart records a top-level hold leaves in its session (opt-in,
// resumeAfterRestart): an open one at the start, a close at the end unless the
// session shuts down, so a restart finds the hold it may resume.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { RECORD_TYPE, type RecordData } from "../core/restart.ts";

type Appends = Pick<ExtensionAPI, "appendEntry">;

export function appendOpen(pi: Appends, d: Extract<RecordData, { op: "open" }>): void {
  pi.appendEntry(RECORD_TYPE, d);
}

export function appendClose(pi: Appends, waitId: string): void {
  const d: RecordData = { v: 1, op: "close", waitId };
  pi.appendEntry(RECORD_TYPE, d);
}
