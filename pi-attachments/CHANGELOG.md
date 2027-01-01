## 0.3.12 (2027-01-01)

- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<1.2.0` to `<1.13.0` (floor unchanged); bumped `@earendil-works/pi-*` devDependencies to `^1.12.0`. Verified against Pi SDK 1.12.0.
- Fixed: registered `session_shutdown` handler to dispose the `ui.onTerminalInput` listener cleanly on `/reload`.
- Tests: added regression coverage for `session_shutdown` teardown and Pi 1.11 leading-`@` path preservation (`@types/global.d.ts`).

## 0.3.11 (2026-10-10)

- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<1.0.0` to `<1.2.0` (floor unchanged); bumped devDependencies to `^1.1.0`. Verified against Pi SDK 1.1.0.

## 0.3.10 (2026-09-30)

- Widened `@earendil-works/pi-coding-agent` peerDependency cap from `<0.88.0` to `<1.0.0` (floor unchanged); bumped devDependencies to `^0.99.1`. Verified against Pi SDK 0.99.1.
- Fixed: `ui.onTerminalInput` disposer is now stored and called before re-registering on `session_start` — listeners previously stacked across session switches, so one paste produced duplicate `[[attach:]]` tokens.
- Fixed: an unreadable image attachment no longer silently degrades to a path chip — `session_start`/`input` now warns via `ui.notify` (`attachments: unreadable image <path>; attached path only`).

# Changelog

## 0.3.9 (2026-09-28)

- Fixed: `isValidShortcut` now matches pi-tui's actual `KeyId` grammar —
  case-insensitive (`Ctrl+Shift+V` was rejected yet worked fine) and no longer
  rejects duplicate modifiers (pi-tui's `parts.includes` treats them as one).
  The new 0.3.8 "never trigger" warning no longer fires for shortcuts that
  actually work.

## 0.3.8 (2026-09-28)

- Fixed: an invalid `pasteFileShortcut` in `settings.json` (previously a silent
  no-op — the keybinding never triggered) now warns at session start via
  `ui.notify` (or `console.warn` without a UI). New `isValidShortcut` validates
  against pi-tui's `KeyId` grammar.
- Docs: README notes `pasteFileShortcut` requires a restart — the shortcut is
  registered when the extension loads.

## 0.3.7 (2026-09-24)

- Fixed: Windows drive-letter paths (`C:\Users\me\shot.png`, `D:/data/x.md`)
  are recognized as path-like in paste payloads and matched by the
  absolute-path token regex; POSIX behavior is unchanged (`isFile()` still
  gates every match).
- Fixed: Windows clipboard file list joins on newlines instead of `;`, so
  filenames containing `;` survive the round-trip.
- Fixed: registry `lookup()` only resolves tokens whose file still exists —
  a stale token (file deleted, machine restarted) now stays literal in the
  message instead of expanding to a dead path.

## 0.3.6 (2026-09-22)

- Fixed: submitting text whose `[[attach:]]` tokens were all hand-deleted now
  clears the attachment tray — stale chips no longer linger when expansion
  produced no references (previously the tray only cleared when expansion ran).
- Documentation: install command uses the `npm:` prefix, consistent with the
  sibling packages.

## 0.3.5 (2026-09-21)

- Widened Pi SDK peer range to `<0.88.0` (devDeps to `^0.87.0`); tested against Pi 0.87.0. No behavioral changes — the 0.87.0 audit found no affected code paths.

## [0.3.4] - 2026-09-21

- Fixed: keystroke prune no longer wipes the whole attachment tray on UIs without `getEditorText` — chips stay queued until submit resolves them.
## [0.3.3] - 2026-09-20

- Widened Pi SDK peer range to `<0.87.0` (devDeps to ^0.86.0); tested against Pi 0.86.0. No behavioral changes — the 0.86.0 audit found no affected code paths.

## [0.3.2] - 2026-09-20

- Fixed: `tray.resolve(raw)` hoisted out of the per-token loop — computed once per submitted message instead of once per `[[attach:]]` token.

## 0.3.1 (2026-09-12)

### Fixed

- Most settings are re-read on session start — editing `attachments.*` in
  settings.json applies to new sessions without restarting pi. Exception:
  `pasteFileShortcut` registers its keybinding when the extension loads, so
  changing it requires a full pi restart.

### Documentation

- CHANGELOG: added the missing 0.3.0 release date (2026-09-07).

## 0.3.0 (2026-09-07)

- **Large text-paste collapse** (Hermes-inspired). Pasting ≥ 10 lines or ≥
  2000 chars of plain text (logs, stack traces, minified JSON) now saves the
  payload to `~/.pi/agent/pastes/paste_<n>_<time>.txt` and inserts one tidy
  `[[attach:paste_….txt]]` token + 📎 chip instead of a wall of text. On
  submit the model sees `📎 /path (pasted text, N lines)` and reads the file
  on demand — unlike Hermes, which re-inlines the full content, this keeps
  the pasted bulk out of the chat text. Below the thresholds pastes pass
  through untouched (pi's built-in `[paste #N]` marker may still apply to
  pass-through pastes >1000 chars / >10 lines); slash-command arguments
  (`/review <big paste>`) never collapse; path-only pastes keep the existing
  per-file token flow.
- New settings: `attachments.pasteCollapseLines` (default 10) and
  `attachments.pasteCollapseChars` (default 2000); `0` disables either.
- Paste files are swept to the newest 50 (Hermes keeps them forever).

## 0.2.2

- **Directories are not attachments.** Pasting/dropping a path that is not an
  existing regular file (a directory, a typo) no longer becomes an
  `[[attach:...]]` token + 📎 chip — it stays plain text in the prompt. The
  model still sees the path and can `ls`/`read` it. The clipboard shortcut
  (alt+shift+v) likewise skips folder copies; a folder-only clipboard reports
  "No files in clipboard".
- Fixed: a dropped/pasted file whose name contains `]` (e.g. `we]ird.png`) now
  attaches on submit instead of silently leaking a dead `[[attach:...]]` token;
  inline mode no longer nests `<file>` blocks when a dropped token and typed
  paths are combined.

## 0.2.1 (2026-09-05)

- Widen Pi SDK peer range to `>=0.85.0 <0.86.0` and bump devDep to `^0.85.0` for Pi 0.85.0 compatibility (no breaking changes; peer cap widening only).

## 0.2.0

- **Readable path references by default (read on demand).** `[[attach:name]]`
  tokens now resolve to `📎 /abs/path` chips — text files are no longer dumped
  into the message as `<file>` content blocks. The model reads the referenced
  file on demand via its `read` tool (works for absolute paths + images
  natively), keeping the transcript tidy and eliminating per-turn token
  re-reads of large content.
- Images keep attaching a real `ImageContent` part alongside the 📎 chip.
- `inlineTextFiles` now defaults to `false`; set `true` to restore the old
  `<file>`-block inlining (Claude Code `@file` style).

## 0.1.0

Initial release.

- **Attachment chips for drag-drop / clipboard paste**: dropping file(s) into the
  terminal (or `alt+shift+v` for Finder/Explorer-copied files) no longer dumps
  raw paths into your prompt. Path-only pastes are intercepted before the
  editor and shown as a tidy 📎 chip list above the input; on submit the chips
  become real attachments.
- **Image path → real attachment**: the `input` hook finds existing image file paths
  (png/jpg/jpeg/webp/gif) in submitted text — including the `/tmp/pi-clipboard-*.png`
  paths Pi's Ctrl+V paste writes and the paths terminals paste on file drag-drop —
  and converts them into real `ImageContent` parts, so the model sees the image
  instead of just a path string.
- **Text-file inlining**: existing absolute text-file paths under
  `attachments.maxInlineBytes` (default 100KB) are replaced with
  `<file name="...">…</file>` blocks (same convention as pi's `@file` CLI args).
- **Paste files from clipboard**: `alt+shift+v` (configurable via
  `attachments.pasteFileShortcut`) reads file references from the OS clipboard
  (macOS Finder, Windows Explorer, Linux X11/Wayland file managers) and pastes
  their paths into the editor.
- Settings under the `attachments` key in `~/.pi/agent/settings.json`:
  `inlineTextFiles` (bool, default true), `maxInlineBytes` (default 100000),
  `pasteFileShortcut` (default `"alt+shift+v"`).
