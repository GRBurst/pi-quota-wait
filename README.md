# pi-quota-wait

A [pi](https://github.com/earendil-works/pi) extension that turns an exhausted
subscription quota window into a timed pause and resume. Where pi retries a
rate-limited request three times in about fourteen seconds and then fails the
run, quota-wait holds the failed turn until the window resets, resumes it
without an extra transcript message, cancels cleanly on Esc, and publishes
versioned events other tools can meter.

Status: under construction. The pure core (settings, rate-limit classifier,
provider header and usage parsers, the wait decision, the coordinator for many
sessions waking at one reset, the restart rule) comes first; the pi hooks, the
packaging and the end-to-end checks follow. There is nothing to install yet.

MIT licensed ([LICENSE](LICENSE), [NOTICE](NOTICE)). Rules for contributors and
agents, the checks and how to run them: [AGENTS.md](AGENTS.md).
