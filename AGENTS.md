# pi-quota-wait: rules for agents

A pi extension (TypeScript, run uncompiled by pi) that turns an exhausted
subscription quota window into a timed pause and resume. Layout: a pure core
(`extensions/quota-wait/core/`: no I/O, no clock, no pi values), an imperative
shell around it (`extensions/quota-wait/shell/`) and the entry point
`extensions/quota-wait/index.ts`. Markdown lives under `docs/`, except this
file and `README.md`.

## Layout

The pure core, `extensions/quota-wait/core/` (tests in `test/`, one file per module):

| Module | Holds |
|---|---|
| `events.ts` | the event contract v1 and its constructors |
| `settings.ts` | the settings keys, defaults and strict validation |
| `classify.ts` | is a failed message a rate limit (`rateLimitLike`) |
| `windows.ts` | readings, exhausted windows, `binding` (the window to wait for) |
| `adapter.ts`, `adapters/anthropic.ts` | per-provider reading of failure headers and the usage payload |
| `decide.ts` | wait, skip, probe or not ours, from the evidence chain |
| `coordinator.ts` | the reducer for many sessions waiting for one reset (episodes: armed, lead-out, open) |
| `restart.ts` | the open-record rule and the restart decision |
| `completions.ts` | the argument slots a slash command offers pi's editor, and what a typed argument prefix matches |
| `runtime-guard.ts` | the single-copy guard, a copy of pi-economics' token-meter guard; not pure (it warns through `console` and keeps a set on `globalThis`) |

The shell, `extensions/quota-wait/shell/` (tests in `test/`: `runtime.test.ts`,
`settings-once.test.ts`, `probe.test.ts`, `ui.test.ts`, `session-*.test.ts`):

| Module | Holds |
|---|---|
| `process.ts` | the process's side, shared through `globalThis`: the runtime (the coordinator with a clock and timers, the last readings, the registry) and the settings, read once |
| `session.ts` | one session's hooks: the feed, the hold, the continuation, cancellation, skips, warming, the command, restart |
| `probe.ts` | the usage request |
| `record.ts` | the restart records (session entries) |
| `ui.ts` | what a waiting session shows, per mode |

`index.ts` installs a session inside the single-copy guard, at `session_start`
(`test/guard.test.ts` loads it as pi does).

## Commands

If a sandbox denies `~/.cache/nix`, point `XDG_CACHE_HOME` and
`XDG_DATA_HOME` at a writable cache directory before running `nix`.

The flake is read through git, so Nix sees only files in the index:
`git add` a new file before building.

Unit tests while developing (Node 22.15 or later: `test/guard.test.ts` uses
`module.registerHooks`; pi 1.7.0 itself needs 22.19, and the checks run
nixpkgs' `nodejs`, 24.x):

    node --test --experimental-strip-types test/*.test.ts

Checks, one capped `nix build` each; never `nix flake check` without a memory cap:

    F=git+file://$PWD o=(--option eval-cache false) cap=$((20 * 1024 * 1024))
    names=$( (ulimit -v $cap && exec timeout -s KILL 300 nix eval --json "$F#checks.x86_64-linux" --apply builtins.attrNames "${o[@]}") ) &&
      names=$(jq -er '.[]' <<<"$names") || echo "LISTING FAILED"
    for c in $names; do
      (ulimit -v $cap && exec timeout -s KILL 900 nix build --no-link -L "$F#checks.x86_64-linux.$c" "${o[@]}") || echo "FAILED $c"
    done

Formatter: Alejandra. `nix build "$F#formatter.x86_64-linux" --no-link --print-out-paths`,
then `<out>/bin/alejandra <files>`.

Commits are unsigned: `git -c commit.gpgsign=false commit`.

## Checks

| Check | What it holds |
|---|---|
| `unit` | `node --test` over `test/*.test.ts`, run while the package builds (`package.nix`; its source holds `README.md`, `docs/` and this file for the tests that read them) |
| `typecheck` | `tsc --strict` over `extensions/`, `test/` and `e2e/` (`test/*.types.ts` are compiled, never run) |
| `typecheck-harness` | the type check's runner accepts a clean tree and rejects an implicit any, a wrong use of pi's declarations and an empty tree |
| `npm-deps` | the toolchain installed from `checks/npm/package-lock.json` is what `package.json` there declares |
| `leak`, `leak-selftest` | the leak scan below, and its own self-test |
| `citations` | `test/citations.test.ts` over every tracked file (the flake's source): no citation of documents kept outside the repository |
| `pi-version` | the end-to-end pi (`pi --version`) is at least the minimum quota-wait supports (1.7.0) and equals the type check's npm package |
| `e2e-<case>` | the real pi against the fake server, one per `e2e/cases/<case>.ts`: `retry` (pi's retry held until the reset; the session's record opens and closes), `continue` (a text pi does not retry: the continuation resends the turn), `noretry` (pi's retry off: the continuation again), `thread` (message threads: the resend is the failed request again), `abort` (an RPC abort during a hold: cancelled for "abort", nothing sent after it), `steer` (an RPC steer during a hold goes out once, after the reset), `child` (a child of pi-setup's actor and its parent wait for one reset: one lead, the roster shows `⏳`, no error notice), `restart` (a quit or a crash during a hold resumes once after a restart; an abort before the quit does not; three scenarios side by side) |

pi's types for the type check come from the npm package
`@earendil-works/pi-coding-agent`, pinned in `checks/npm` to the version the end-to-end
pi runs (1.8.0; the extension supports 1.7.0 or later), through the committed lock: no pi build for
the types. The flake input `pi` (`github:earendil-works/pi/v1.8.0`, not
followed: upstream's own build with its own nixpkgs) is the real pi of the
end-to-end checks; it serves them only, and `pi-version` requires its
version to equal the npm package's, so there is one version of pi in use.
The flake input `pi-setup` is check-only too: its package `actor-subagents`
(the patched actor) is the actor of `e2e-child`; its own pi input follows
`pi`. It follows pi-setup's default branch: update it on purpose
(`nix flake update pi-setup`), never in a bulk update.

Updating pi: bump the tag of the input and the npm package together
(`nix flake lock --update-input pi`, then `checks/npm` as below), build
`pi-version` once with `timeout -s KILL 3600` instead of 900 (the first build
of a pi release fetches its npm dependencies and builds it from source; about
3 min with a warm binary cache, far longer without), then run every `e2e-*`
check. Later builds hit the store.

## End-to-end cases

`e2e/run.ts <case> [--disabled]` runs `e2e/cases/<case>.ts` against the real
pi (`$QW_PI`) and `e2e/fake-anthropic.ts`, a fake Messages API on localhost
answering by the case's rules (times from the first request; `$RESET` in a
header is the case's reset in Unix seconds) and logging every request. The
harness (`e2e/harness.ts`) gives pi a fresh agent dir (OAuth credentials,
`models.json` pointing at the fake, quota-wait's settings enabled with
`marginMs` 0 and `jitterMs` [0, 200]), loads quota-wait and `e2e/probe-ext.ts`
(it appends every `quota-wait:v1` event to `$QW_EVENTS` and every status a
session sets to `$QW_STATUS`) with `-e` and
nothing discovered, and exits 0 iff every `check` of the case held.
`checks/e2e.nix` runs each case as written (it must pass) and with
`--disabled` (quota-wait off: it must fail). Locally, with `TMPDIR` set to a
writable directory (`child` also needs `QW_ACTOR`, the actor package's out):

    QW_PI=<pi's out>/bin/pi node --experimental-strip-types e2e/run.ts retry

Run it without `ulimit -v`: pi's WebAssembly reserves more address space
than the cap allows (`Cannot allocate Wasm memory`). With a nix daemon the capped `nix build`
is unaffected: the cap applies to the nix client, not to the daemon's build.

Change `checks/npm/package.json`, then `npm install --package-lock-only
--ignore-scripts` there, then set `npmDepsHash` in `checks/npm/default.nix` to
the hash a build with `lib.fakeHash` reports.

## Rules

- Tests first: every change starts with a failing check; a new check is seen red once.
- The core imports nothing at runtime but relative paths, and reads no clock,
  randomness, process, timer or fetch (`test/imports.test.ts` checks both,
  for every file under `core/`, adapters included, but `runtime-guard.ts`: the
  shell's guard, kept under `core/` like the other components' copies;
  its line `const CHANNEL = "pi-economics:claim:v1";` is their shared wire
  protocol, never change it);
  `core/settings.ts` and `core/events.ts` import nothing at all (pi-setup runs
  the settings parser with bare node, consumers copy the event types). Only
  `index.ts` imports a value from pi; every other file uses `import type`.
- The sources hold no `tsconfig.json` and no `node_modules`.
- `docs/settings.md` and `docs/events.md` are what consumers read: a
  settings key or an event type changes with its document
  (`test/docs.test.ts`: a row per key with its default, the contract quoted
  verbatim from `core/events.ts`, README links both).
- The event contract (`core/events.ts`, channel `quota-wait:v1`) is frozen: a
  change only adds optional fields; removing a field or changing its meaning
  bumps `v`.
- The leak check scans every tracked file, without exclusion: no e-mail
  addresses (any case), home paths of named users (`/home/<name>`, quoted or
  not), `git+ssh` URLs, private (RFC 1918) or Tailscale (CGNAT /10)
  addresses, LAN host URLs (`http://<one-label host>`, not `localhost`) or
  names under `.local`, `.lan`, `.home.arpa`, `.ts.net`; a worktree's `.git`
  file is skipped. Fixtures use the user `u` and hosts `localhost`,
  `*.invalid` or one letter.
- Work in a worktree under `.worktrees/` (gitignored) for anything beyond a
  single task; remove it after the merge.
- `flake.lock` changes only when a task needs it.
