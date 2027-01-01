# Changelog

All notable changes to `pi-rtk` will be documented in this file.

## [0.2.9] - 2027-01-01

- Pi 1.12 compatibility: bump `@earendil-works/pi-coding-agent` devDependency to `^1.12.0` (keeping `*` peer dependency), refresh lockfile, and verify `npm test`, `npm run typecheck`, and `npm pack --dry-run`.

## [0.2.8] - 2026-09-28

- Prompt truth: the `before_agent_start` note ("Your bash commands are
  transparently rewritten through RTK…") is no longer injected while `rtk` is
  known-unavailable — the model was told about rewrites that never happen.
  Availability is re-checked every turn, so once the 30s re-probe flips the
  binary back to available, the note is injected again on subsequent turns.

## [0.2.7] - 2026-09-26

- Honest status footer: `rtk ✓` now only shows when the binary is not
  known-missing — a failed/unavailable rewrite flips the indicator to `rtk ⚠`
  (rewrites pass through unchanged) instead of leaving a misleading ✓. Status
  updates after each availability check, not just at session start.

## [0.2.6] - 2026-09-26

- Fix: the eval gate now covers the shell interpreter family (`bash`/`sh`/
  `zsh`/`ksh`/`fish`/`dash`/`ash`/`csh`/`tcsh` with `-c`) and `env`-prefixed
  interpreters (`env node -e …`, `env -i bash -c …`). Previously `rtk bash -c
  '<arbitrary script>'` passed the safety gate despite the gate's intent that
  RTK never touch inline scripts. Plain script-file runs (`bash deploy.sh`,
  `env CI=1 npm test`) stay allowed.
- Tests: untracked `safe-rewrite.test.js` committed and extended with the new
  interpreter/env cases (10 → 23 tests).

## [0.2.5] - 2026-09-22

- Fix: `isSafeRewrite` now rejects command substitution (`$(…)`), subshell
  parens, and newlines in rewrites — previously only `[|><;&\`]` was blocked,
  so `rtk cat a $(rm -rf /)` passed the safety gate. Quote-aware: single-quoted
  and backslash-escaped characters stay allowed, and parens inside double
  quotes are literal and stay allowed (e.g. `git commit -m "fix (bug)"`).

## [0.2.4] - 2026-09-21

- Fix: `isEvalCommand` now flags `php -r`, `perl -E`, and `deno eval` inline
  scripts so RTK never rewrites them (inline code was getting mangled).

## [0.2.3] - 2026-09-20

- Docs: README Test section now names the real test command (`node --test extensions/test/*.test.js`) instead of a manual smoke run.

## 0.2.2 (2026-09-13)

### Fixed

- `/reload` crash `(0, _versionGate.isAtLeastVersion) is not a function`: the
  0.2.1 dedup imported a NEW export from the existing `version-gate.js`, but
  pi's jiti loader pairs a reloaded `index.ts` with a stale cached copy of
  existing sibling modules — sessions started before 0.2.1 kept crashing until
  fully restarted. `isAtLeastVersion` is a local duplicate in `index.ts` again
  (deliberate, `ponytail:`-marked) and the `version-gate.js` export surface is
  back to the 0.2.0 shape, so both cached vintages heal on next `/reload`.
  Sibling export surfaces (`version-gate.js`, `findFallback.js`) are now
  frozen by a regression test — new helpers must go in brand-new files.

## 0.2.1 (2026-09-12)

### Changed

- `isAtLeastVersion` is now imported from `version-gate.js` instead of a
  verbatim duplicate in `index.ts`.
- `/rtk status` reuses the version fetched by `checkRtkAvailable` instead of
  spawning `rtk --version` a second time.

### Fixed

- README no longer claims `RTK_DISABLED` is read from cwd/Pi-global `.env`
  files — it is read from the process environment only.
- Clarified the availability-gate comment: rtk >= 0.23 is required for
  availability; >= 0.46 only re-enables find passthrough.

## 0.2.0 (2026-08-31)

### Changed

- find-predicate blocklist is now version-gated: rtk ≥ 0.46 dispatches on find's
  grammar and passes unmodeled predicates through to real find (never-worse
  guard), so `-not/!/-or/-o/-and/-a/-newer/-perm/-size/-mtime/-mmin/-atime/
  -amin/-ctime/-cmin/-empty/-link` and `(` `)` groups rewrite again (round-trip
  verified against native find). rtk < 0.46 keeps the old strict blocklist.
- Always rejected regardless of version: `-exec/-execdir/-delete/-print0/
  -fprint0/-fprintf/-fprint/-regex/-iregex/-regextype` (mutating or consumer-
  contract tokens where rtk's compact display is lossy).

### Added

- `npm test` script (`node --test`) — findFallback tests were present but never
  run by CI's `npm pack --dry-run`.

### Fixed

- Version-gate helpers live in a new `version-gate.js` module instead of new
  exports in `findFallback.js`: pi's jiti loader can pair a reloaded `index.ts`
  with a stale cached copy of an existing module, which crashed at import
  (`parseSemver is not a function`). New imports must target new files.

## 0.1.13 (2026-08-29)

### Added

- `/rtk` argument completion offers `enable|disable|status`.

## 0.1.12 (2026-08-05)

### Improvements

- Patch version bump for release sync and package documentation update.

## 0.1.11 (2026-07-30)

### Improvements

- Patch version bump for release sync and package documentation update.

## 0.1.10 (2026-07-24)

### Improvements

- Fixed handling for `!cmd` user shell command rewrites and context-visible commands.

## 0.1.8 (2026-07-10)

### Features

- Initial release of `pi-rtk` bash tool token rewriting extension.
