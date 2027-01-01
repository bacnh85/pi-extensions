# Changelog

## 0.1.13 - 2027-01-01

- Catalog: synced 4 drifted descriptions in `catalog.json` with their
  `package.json` files (`pi-classifier` default-on note, `pi-selfskills`
  write/delete, `pi-ux` design direction, `pi-web` real-browser interaction
  and providers).
- README: added missing `pi-classifier` row to the curated catalog table and
  aligned the `pi-selfskills`, `pi-ux`, and `pi-web` summaries.

## 0.1.12 - 2026-09-28

- Fixed: non-interactive `add`/`remove`/`update` no longer die with a cryptic
  `spawnSync pi ENOENT` when the `pi` binary isn't installed — they now print the
  same friendly "`pi` not found on PATH. Install it first" hint the interactive
  installer has always shown, and exit 1.

## 0.1.11 - 2026-09-26

- Catalog: added the missing `pi-classifier` entry — `pi-hub add pi-classifier`
  now resolves to `npm:@bacnh85/pi-classifier` instead of falling through to
  an unscoped (unvetted) npm name, and the interactive picker lists it.
- Added a catalog completeness test: every monorepo package with a `pi` key
  must have a catalog entry (guards future drift).
- Package ships `extensions/package.json` (module-type marker, consistent with
  sibling packages).

## 0.1.10 - 2026-09-24

- Fixed: interactive install now prints a failure summary (`N install(s)
  failed`) — `-y` users no longer miss failed installs.
- Fixed: a lone ESC quits the picker (same as `q`/Ctrl-C).
- Fixed: sources carrying shell metacharacters (`pkg&whoami`) are rejected
  with `invalid source: "…"` instead of reaching the win32 shell path.

## 0.1.9 (2026-09-22)

- Fixed: a `pi` child killed by a signal (status null) was reported as success by `add`/`remove` — `pi()` now treats signal death as failure (exit 1) instead of `status ?? 0`.
- Fixed: `searchCatalog` dir matching is now case-insensitive like name/description.
- Fixed: 0.1.5 entry said "33 installable packages"; catalog.json has 32.
- Cleanup: dropped unused `fileURLToPath` import.

## [0.1.8] - 2026-09-21

- Fixed: failed installs/removes now exit 1 — `add` and the interactive installer printed `install failed: <pkg>` but still exited 0 (so `pi-hub add x && …` chains proceeded on failure); both count failed installs and return 1. `remove` propagates the `pi remove` exit status like `update` already does.

## [0.1.7] - 2026-09-20

- Fixed: interactive installer now checks each `pi install` exit status like `add` does — a failed install prints `install failed: <source>` instead of silence.
- Docs: dropped the stale inline "Versions:" sentence from the README (CHANGELOG owns history).

## 0.1.6 (2026-09-18)

- `remove` rejects `-l/--local` with a clear error instead of silently ignoring it (local scope only applies to `add`).
- Settings resolution honors `PI_CODING_AGENT_DIR` (wins over `HOME`/`USERPROFILE` when set) for `list`/`remove`.

## 0.1.5

- Catalog: add the three missing entries (pi-attachments, pi-cron, pi-selfskills). Bare-shorthand `add pi-cron` previously fell through `resolveSource` to the unscoped npm name `pi-cron` (fails, or could hit an unvetted same-named package); all 32 installable packages are now curated.

## 0.1.4

- Windows: shell out to `pi` via `cmd` (npm shims are `pi.cmd`, which `spawnSync` can't PATHEXT-resolve without a shell — `pi --version` reported "not found" with pi installed). Applies to the installability check, `add`/`remove`, and `update`.
- Windows: `list`/`remove` fell back to `/.pi/agent/settings.json` because `HOME` is unset; settings now resolve via `HOME` → `USERPROFILE` → `os.homedir()`.
- Windows: `find` intermittently exited 127 (libuv teardown assert) because the bin called `process.exit()` while searchNpm's pooled socket was mid-close; success paths now exit by draining the event loop instead.
- Catalog: drop `pi-hub` and `pi-config-panel` — neither is installable into pi (standalone CLI / shared library dependency). Removed the `pi-package` keyword from pi-hub so npm `keywords:pi-package` discovery stops listing it too (pi-config-panel unlisted likewise).

## 0.1.3

- Fix hang after install: the picker left stdin resumed/raw, keeping the event loop alive after `main()` resolved. Now pauses stdin in cleanup and exits explicitly once pending stdout flushes.
- Wider descriptions: picker rows use full terminal width (name column padded, description fills the rest) and the detail line shows the full npm name + description; `find` no longer caps descriptions at 100 chars.

## 0.1.2

- Regenerate catalog: pi-hub's own entry pointed at the pre-rename unscoped name (`pi-hub` → `@bacnh85/pi-hub`), which would have resolved `pi-hub add pi-hub` to a nonexistent npm package.

## 0.1.1

- Fix picker redraw: first item line was indented after arrow-key navigation (`moveCursor(0, -N)` keeps the column; now emits `\r` first) and the frame drifted up one row per redraw (hint line has no trailing `\n`; up-move is now `items.length + 1`).

## 0.1.0

- Published as `@bacnh85/pi-hub` (unscoped `pi-hub` rejected by npm — name too similar to `github`).
- Initial release: interactive catalog browser, `add` with shorthand resolution (curated dir name / scoped npm / owner-repo / passthrough), `find` merging curated catalog + npm `keywords:pi-package` search, `list` from pi settings, `remove`, `update` passthrough.
- Zero runtime dependencies; plain JS ESM; Node ≥ 20.
