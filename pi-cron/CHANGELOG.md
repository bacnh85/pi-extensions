# Changelog

## 0.4.1 (2027-01-01)

- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<1.2.0` to `<1.13.0` (floor unchanged); bumped `@earendil-works/pi-coding-agent` devDependency to `^1.12.0`. Verified against Pi SDK 1.12.0.
- Fixed: registered `session_shutdown` handler to disarm the scheduler interval timer and send `SIGTERM` to active headless child processes cleanly on `/reload`.
- Security (backport from `ceulen` `b9afd84`): added `--` before `job.prompt` in both `renderExport` and `runHeadless` so leading-dash prompts cannot inject CLI flags, and created headless run logs with mode `0600`.

## 0.4.0 (2026-10-10)

- **Deferred tool tier** (ceulen pattern): the `cron` tool now register `exposure: "deferred"` — not declared to the model until `tool_search` loads them (they stay callable via `ctx.executeTool`/codemode). The package now force-activates `tool_search` in `session_start` when it defers tools (pi only auto-activates discovery for MCP servers). Unit tests pin the exposure flags and the activation branches.
- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<1.0.0` to `<1.2.0` (floor unchanged); bumped devDependencies to `^1.1.0`. Verified against Pi SDK 1.1.0.

## 0.3.11 (2026-10-10)

- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<1.0.0` to `<1.2.0` (floor unchanged); bumped devDependencies to `^1.1.0`. Verified against Pi SDK 1.1.0.

## 0.3.10 (2026-09-29)

- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<0.88.0` to `<1.0.0` (floor unchanged); bumped devDependencies to `^0.99.1`. Verified against Pi SDK 0.99.1.

## 0.3.9 (2026-09-28)

### Fixed

- **Security: project cron settings are trust-gated.** `readCronSettings` takes
  a `{ project }` option (default `true`); `project: false` skips `cwd/.pi`
  entirely. Load-time read is global-only (no ctx yet); `session_start` re-reads
  the repo scope with `ctx?.isProjectTrusted?.() === true` and re-arms the timer
  if tickMs changed. Previously an untrusted checkout could re-enable the
  scheduler or shrink tickMs via its `cwd/.pi/settings.json` (same pattern as
  pi-router 1.1.9 / pi-commandcode 0.2.6 / pi-references).
- `action:"logs"` no longer throws when a log vanishes between listing and
  read (external cleanup, concurrent export) — returns a graceful "log gone"
  message instead of a raw ENOENT/EISDIR.

### Tests

- Dispatcher tests for `action:"test"` (preview + invalid/missing schedule) and
  `action:"logs"` (no log, happy tail, vanished log).
- `readCronSettings({project:false})` ignores repo settings.

## 0.3.8 (2026-09-26)

- Tests: `cwd-repro.test.ts` is now hermetic — saves and strips
  `PI_CRON_DISABLED` for the test body and restores it in the existing
  `finally`. Previously a cron-fired (headless) session that ran `npm test`
  with the env var exported failed spuriously: the loop guard refused
  `action:"add"`.

## 0.3.7 (2026-09-26)

- **Behavior change:** unpinned jobs no longer fire into a session whose cwd
  differs from the job's recorded `cwd`. Previously, whichever session ticked
  first delivered the follow-up turn — so a job added in project A could run
  its prompt under project B. A foreign-cwd session now skips the fire and
  marks it `[FAIL: cwd mismatch …]` (visible in `cron list` / `logs`); retry
  with `action:"run"` from the right cwd, or pin `model`/`thinking` to run
  headless in `job.cwd` regardless of which session ticks. Pinned jobs are
  unchanged (they already spawned with `cwd: job.cwd`).
- Tests: new regression test for the cwd guard (`cwd-repro.test.ts`), wired
  into the mocha spec glob (`*.test.ts`).
- Docs: README gained a "Working directory" section describing the guard.

## 0.3.6 (2026-09-24)

- **Bug fix:** a `saveJobs` throw after `markFired` re-fired due jobs on every
  tick — `lastRun` was advanced in memory but never persisted, so jobs stayed
  due forever. `tickOnce` now catches the persistence failure, logs a warning,
  and defers firing: on-disk jobs stay due and fire on the next tick once
  persistence recovers, with no per-tick spam and no lost fires.
- Docs: completed the 0.3.5 housekeeping bullet that was truncated
  mid-sentence.

## 0.3.5 (2026-09-22)

- **Bug fix:** `latestLog` prefix collision — job `a` could read sibling job
  `a-b`'s logs (both start with `a-`). The job-name prefix match now requires
  a digit after the dash, so only `a-<timestamp>.log` files count.
- Docs: loop-guard wording corrected in header, README, and skill — it's a 30s
  window after arming, not in-flight immunity (a fired turn running >30s can
  mutate). `enable`/`disable` added to the mutating-actions list in the skill.
- Housekeeping: stale "hard 10-min cap" ponytail comment refreshed (timeoutMs
  is now `cron.timeoutMs`-configurable — 1min–24h clamp, default unchanged at
  10min).

## 0.3.4 (2026-09-21)

- Widened Pi SDK peer range to `<0.88.0` (devDeps to `^0.87.0`); tested against Pi 0.87.0. No behavioral changes — the 0.87.0 audit found no affected code paths.

## 0.3.3

- Widened Pi SDK peer range to `<0.87.0` (devDeps to ^0.86.0); tested against Pi 0.86.0. No behavioral changes — the 0.86.0 audit found no affected code paths.

## 0.3.2

- Headless (pinned-job) children no longer inherit `HERDR_ENV`, so the
  subagent runner auto-detect can't pick the herdr runner inside an unattended
  run — each herdr pane is a full interactive pi host that starts its own A2A
  server and registers with every configured gateway, and an overnight job
  delegating to workers multiplied into a gateway `429` registration storm
  (12+ concurrent registrations, one port-climbing peer each). An explicit
  `runner:"herdr"` pin in a job prompt still degrades safely: pi-subagent
  returns an sdk-runner error the agent proceeds on. Interactive sessions are
  unaffected — `HERDR_ENV` only stops propagating into cron's headless
  children.

## 0.3.1

- `cron.timeoutMs` setting — the headless (pinned-job) child run cap is now configurable instead of hardwired at 10min (clamped 1min–24h, default unchanged). A pinned nightly review job was getting SIGTERM'd at exactly 10min (exit 143, empty log) because reviewing/upgrading a 30-package monorepo can't finish in 10 minutes. Set e.g. `{ "cron": { "timeoutMs": 10800000 } }` for a 3h leash.

## 0.3.0

- `enable` / `disable` actions — jobs can finally be paused/resumed without hand-editing `jobs.json` (the `DISABLED` list state was previously unreachable from the tool). `disable` keeps the schedule and skips ticks/export; `enable` recomputes `nextRun` from now, which also fixes a latent trap: a parked job (`markFired` sets `nextRun=MAX_SAFE_INTEGER` on dead schedules) would never fire again after a flag-only enable, and a long-disabled job would catch-up-fire once instead of resuming at its next occurrence.
- `add` accepts `enabled: false` to create a job already disabled.
- Both new actions are mutating (loop guard + headless `PI_CRON_DISABLED` refusal cover them); `run` on a disabled job now hints at the `enable` action.

## 0.2.0

- Model & thinking pins per job (`model`, `thinking`) — pinned jobs run headless in their own `pi -p` process (10-min cap), output logged under `<agentDir>/cron/logs/`, result delivered back as a follow-up. Hermes-style per-job model/reasoning pin.
- Hardening: headless children run with `PI_CRON_DISABLED=1` (scheduler off inside them — no parent/child `jobs.json` races, no duplicate fires) and refuse job mutations at the tool level; loop guard is a time-based 30s linger window after the last armed fire (no counter — SDK events carry no turn identity; over-arms rather than under-arms while cron turns are queued); `isJob` validates schedule, job names, pins, and status fields at load, and `export` skips jobs whose prompt/cwd/model contain newlines, blocking crontab injection from hand-edited files and tool-added multi-line prompts.
- Failure visibility: every fire records `lastStatus` (`ok`/`fail`) + `lastError` on the job (shown in `list` as `[ok]` / `[FAIL: …]`); new `logs` action tails a job's newest run log. `run` doubles as retry.

## 0.1.0

Initial release.

- `cron` tool: `add` / `remove` / `list` / `run` / `test` / `export` actions.
- Jobs fire a prompt into the live session while pi is running (30s in-process
  timer); past-due jobs catch up once on the next tick.
- `/cron` command lists jobs.
- Loop guard: mutating actions refused while a cron-fired turn is in flight.
- `export` prints crontab lines (headless `pi -p --no-session`) for 24/7 coverage.
- Storage: `<agentDir>/cron/jobs.json`, atomic writes, corrupt-file quarantine.
- Settings: `cron.enabled` kill switch, `cron.tickMs` tick interval.
