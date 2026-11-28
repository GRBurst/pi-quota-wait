// quota-wait: a turn that failed on a used-up subscription window waits for
// the window's reset and resumes. pi loads this file; the logic lives in
// ./shell (pi-facing) and ./core (pure).
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardSingleCopy } from "./core/runtime-guard.ts";
import { install, sessionDeps } from "./shell/session.ts";

export default function quotaWait(pi: ExtensionAPI): void {
  guardSingleCopy(pi, "quota-wait", fileURLToPath(import.meta.url), (p) => install(p, sessionDeps(getAgentDir())));
}
