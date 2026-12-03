# Settings

quota-wait reads one file, `<agentDir>/quota-wait/settings.json` (pi's agent
dir, `~/.pi/agent` unless `PI_CODING_AGENT_DIR` moves it), once per process:
a change applies after pi restarts, not after `/reload`. pi-setup writes it
from `programs.pi.quotaWait`; without Nix, write it yourself.

A missing file is the defaults: quota-wait is off. A file that cannot be read
or parsed, or that holds an unknown key or a wrong value, leaves quota-wait
**off** and warns once per process (`quota-wait: settings ignored: <reason>`):
a typo never runs the defaults. Keys left out take their defaults.

| Key | Default | Allowed | Meaning |
|---|---|---|---|
| `enabled` | `false` | boolean | quota-wait acts only when `true` |
| `providers` | `["anthropic"]` | non-empty array of `"anthropic"` | the providers whose quota windows it waits for |
| `maxWaitMs` | `21600000` | integer, 1 to 604800000 (7 days) | the longest wait: a reset later than this is a `skip` (`beyond-max-wait`) and pi fails the run as before |
| `marginMs` | `5000` | integer ≥ 0 | added to the provider's reset time before waking |
| `jitterMs` | `[1000,30000]` | `[min, max]`, integers, 0 ≤ min ≤ max ≤ 300000 | a random delay in this range, drawn for each reset a process waits for, spreads processes waking at one reset |
| `staggerMs` | `1000` | integer ≥ 0 | after the first session of a reset succeeds, the other waiting sessions of the process resume this far apart |
| `leadTimeoutMs` | `90000` | integer ≥ 1 | how long the others wait for the first session's answer before they go anyway |
| `maxWaitsPerRun` | `3` | integer ≥ 1 | waits per run; one more is a `skip` (`loop`) |
| `usageProbe` | `false` | boolean | when a rate-limited failure carries no reset, ask the provider's usage endpoint once |
| `resumeAfterRestart` | `false` | boolean | a top-level session that quit or crashed during a wait resumes it when pi starts it again (below) |

An example that waits at most two hours and survives a restart:

```json
{ "enabled": true, "maxWaitMs": 7200000, "resumeAfterRestart": true }
```

## Session entries

With `resumeAfterRestart`, a top-level session's hold writes two custom
entries into its session file: one when it begins, one when it ends (ISO
times):

```json
{"type":"custom","customType":"quota-wait-record","data":{"v":1,"op":"open","waitId":"…","provider":"anthropic","model":"…","window":"5h","resetAt":"…","since":"…"}}
{"type":"custom","customType":"quota-wait-record","data":{"v":1,"op":"close","waitId":"…"}}
```

`scope` follows `window` in an open record when the window has one. When the
session starts again, it resumes once if its last record is an open one,
nothing of the conversation came after it, the turn before it failed and its
window is not stale: it waits out the rest of the window (`mode: "restart"`,
"Type to cancel."), then sends one message (`customType`
`quota-wait-resume`, "Quota window reset; continuing the interrupted run.").
Anything typed before then cancels it. An Esc ends the record, so an
interrupted run never resumes; a quit or a crash leaves it open.

quota-wait writes no other file.
