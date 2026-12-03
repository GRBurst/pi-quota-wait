# pi-quota-wait

A [pi](https://github.com/earendil-works/pi) extension that turns an exhausted
subscription quota window into a timed pause and resume. Where pi retries a
rate-limited request three times in about fourteen seconds and then fails the
run, quota-wait holds the failed turn until the window resets, resumes it
without an extra transcript message, cancels cleanly on Esc, and publishes
versioned events other tools can meter.

## What it does

When a run fails on a rate limit of a subscription (Anthropic's 5-hour or
7-day window), quota-wait looks for the window's reset: in the failed
response's headers, in another session of the process already waiting for
it, in the last reading seen before the failure, or, with `usageProbe`, at
the provider's usage endpoint. If the reset is within `maxWaitMs` (6 hours by
default), the failed turn waits for it and is sent again, as pi's own retry
or, where pi would not retry, as a continuation of the run; the transcript
gets no extra message. Otherwise pi fails the run as it always did.

Sessions of one process (a main session and its subagent children) that wait
for the same reset wake together: one tries first, and the others follow,
one second apart, once it succeeds. If it fails again, everyone waits for the
new reset.

quota-wait is off until its settings file enables it, and handles the
providers its settings list (Anthropic only, for now).

## Install

Requires pi 1.7.0 or later.

With [pi-setup](https://github.com/GRBurst/pi-setup) (Home Manager), its
option `programs.pi.quotaWait.enable = true;` writes the settings file and
loads quota-wait in the main session and in subagent children;
`programs.pi.quotaWait.settings` sets the other keys.

Without Nix:

```sh
pi install git:github.com/GRBurst/pi-quota-wait@v0.1.0
mkdir -p ~/.pi/agent/quota-wait
echo '{ "enabled": true }' > ~/.pi/agent/quota-wait/settings.json
```

(Another agent dir if `PI_CODING_AGENT_DIR` moves it.) Every key, its
default and its range: [docs/settings.md](docs/settings.md).

Subagent children of pi-actor-subagents load quota-wait only if
`<agentDir>/actor-subagents/settings.json` lists it in `childExtensions`
(pi-setup does that for you):

```json
{"childExtensions": ["~/.pi/agent/git/github.com/GRBurst/pi-quota-wait/extensions/quota-wait/index.ts"]}
```

Load quota-wait last where the host allows it: a waiting turn also delays
the `turn_end` handlers of the extensions loaded after it. pi loads packages
in the order of `packages` in its `settings.json`, and `pi install` appends.

## While it waits

Every waiting session sets a short status, `⏳ 5h → 14:00` (the wake time,
local; the weekday when it is not today). A top-level session also says it
the way its mode can:

- TUI: a widget, "Anthropic 5-hour limit reached; resuming at 14:00:12 (1 h
  12 min). Esc cancels.", and no working indicator (the run is not working).
- RPC: a notification when the wait begins and when it ends.
- Print and JSON: one line on stderr when the wait begins and when it ends.

A subagent child shows only the status (the actor's roster lists it) and
writes nothing else: its parent speaks for it. `/quota-wait` lists the
process's waits; `/quota-wait cancel` cancels them all. While a provider's
window is used up, pi's idle cache warming for it stops (a warm request
would only fail).

## Cancelling, quitting, restarting

- **Esc** (or an RPC `abort`) cancels the wait: the run settles with its
  error and never resumes, not even after a restart. Changing the model
  cancels it too.
- **A quit or a crash** during a wait: with `resumeAfterRestart` on, a
  top-level session that pi opens again (`pi --continue`, `/resume`) waits
  out the rest of the window and resumes the interrupted run once; it says
  "Type to cancel.", and anything typed before then cancels it. Without the
  setting, nothing resumes.
- **The 2-second window:** pi aborts the run before every quit, so quota-wait
  tells an Esc from a quit by what follows the abort within 2 seconds. An Esc
  followed by a quit within 2 seconds counts as a quit: with
  `resumeAfterRestart` the run resumes after the restart.
- **`/reload` is refused during a wait** (pi: "Wait for the current response
  to finish before reloading"): press Esc first, or wait.
- **Settings are read once per process:** a change applies after pi
  restarts, not after `/reload`.

## For other tools

Each wait is a `start` and an `end` event (or a `skip` when quota-wait will
not wait) on channel `quota-wait:v1`, on the waiting session's event bus and
through the process registry `globalThis.__quotaWait_v1`. pi-economics'
token meter logs them; a router can tell a waiting session from a stuck one.
The frozen contract, its invariants and the rule for process-wide consumers:
[docs/events.md](docs/events.md).

MIT licensed ([LICENSE](LICENSE), [NOTICE](NOTICE)). Rules for contributors and
agents, the checks and how to run them: [AGENTS.md](AGENTS.md).
