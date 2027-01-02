# Changelog

## 0.2.11 (2027-01-01)

- Passed `{ blockedKind: "permission" }` to `ctx.ui.select()` on permission approval prompts (Pi 1.6.1+ OSC 7501 status; `select()` otherwise defaults to `"question"`).

## 0.2.10 (2026-09-30)

- A parsed-but-wrong-shape settings file now warns and continues to the next settings location (pattern ported from pi-references 0.1.8) instead of being silently skipped.

## 0.2.9 (2026-09-28)

### Fixed

- **Security follow-up: permanent-allowlist writes are trust-gated too.** With
  the project read scope now skipped in untrusted projects, "Add to permanent
  allowlist" still wrote `<cwd>/.pi/settings.json` — a file this extension no
  longer reads there, so the rule was a silent no-op (every identical call
  re-prompted and re-wrote) and the write modified a repo-controlled file. In
  untrusted projects the rule now persists to global scope
  (`PI_CODING_AGENT_DIR|~/.pi/agent`, then `~/.pi/agents`).

- **Security: project settings are now trust-gated.** `readSettingsKey` takes a
  `{ project }` option (default `true`); the `tool_call` handler passes
  `project: ctx?.isProjectTrusted?.() === true`. Previously an untrusted repo
  could ship `cwd/.pi/settings.json` with `{"permission":{"*":"allow"}}` that
  fully shadowed the user's global rules (first-match-wins) and disabled every
  ask/deny guardrail. Same pattern as pi-references 0.1.4.
- Misconfigured rules that parse but can never match now warn once per session
  via `ctx.ui.notify` instead of silently no-op'ing: a string-valued
  `external_directory` (rule resolution needs an object) and unknown action
  verbs (treated as no-opinion).

### Tests

- Untrusted cwd ignores project `.pi/settings.json`; trusted reads it.
- `readSettingsKey({project:false})` skips `cwd/.pi` entirely.
- One-time invalid-rule warning (fires once, silent on valid rules).

## 0.2.7 (2026-09-26)

- **Security: scoped path rules now match normalized subjects.** Path-tool
  rules (`read`/`write`/`edit`/`grep`/`find`/`ls`) are matched against the
  traversal-normalized relative form and the absolute form instead of the raw
  string: `write src/../../.bashrc` can no longer satisfy a `src/*` allow, and
  an absolute `/proj/private/key.pem` now matches a relative `private/*` deny.
  Relative patterns match the relative subject, absolute/`~` patterns the
  absolute form; insertion order + last-match-wins semantics unchanged.
  Session-remember and allowlist keys use the same normalized subject.
- Absolute-pattern recognition covers win32 drive-letter forms (`C:\…`), and
  drive-letter paths/cwds resolve under `path.win32` even on a posix host —
  a `C:\private\*` deny previously matched nothing.

## 0.2.6 (2026-09-24)

### Fixed

- **Security: `~/…` paths bypassed the `external_directory` deny gate.**
  `resolveCall` ran `isExternal` on the RAW path: `~/ext/file` posix-resolved
  relative to cwd (`/proj/~/ext/file`) → classified internal → the deny rule
  was never checked — while the path tool itself expands `~` to an external
  file. `~`/`$HOME` is now expanded before the boundary check (the same
  expansion the rule-matching subject already used); empty home → expansion is
  identity → behavior unchanged.

### Tests

- Regression: `external_directory: {"*": "deny", "~/projects/**": "allow"}` —
  `read ~/ext/file` blocks with the external_directory reason; `read
  ~/projects/x` still allowed.
- Rewrote the tautological stale-runner test: the old assertions
  (`result === undefined || block === false || block === true` plus an
  un-awaited `doesNotThrow` promise) could never fail; it now awaits the
  handler and asserts the ask → "Allow once" → allow path resolves.

## 0.2.5 (2026-09-22)

### Fixed

- **Windows: `external_directory` deny blocked ALL path tool calls.**
  `isExternal()` used an `abs.startsWith(root + "/")` prefix check, but win32
  `node:path` resolve yields backslash separators — every path was classified
  external and the deny gate fired on everything. Containment now uses
  `path.relative()` with the canonical `..`+separator boundary check, so a
  legal workspace file named `..env` (whose relative path string also starts
  with `..`) is not misclassified as external. Exported for unit testing;
  regression tests run the containment logic against `path.win32` fixtures,
  exercising the exact code path production Windows takes.
- Hand-rolled `join()` with `/` replaced by `node:path.join` throughout
  (settings-dir and `~` expansion paths) — no more mixed separators on win32.

## 0.2.4 (2026-09-21)

### Fixed

- **`..` traversal bypassed the `external_directory` deny gate.** `resolve()`
  used a hand-rolled join that left `..` unnormalized, so a path like
  `../../etc/passwd` became `/proj/../../etc/passwd` and `isExternal()`'s
  prefix check classified it as internal — the deny rule never fired. Path
  resolution now uses `node:path` `resolve` (stdlib, still zero-dep), so both
  sides normalize and traversal paths are correctly classified external.
  Regression-tested.

## 0.2.3 (2026-09-18)

### Fixed

- **Repeated DENIED calls no longer trip the doom-loop guard.** The call
  signature was pushed into the doom-loop ring before allow/deny resolution,
  so three identical denied calls surfaced "Doom-loop blocked" and masked the
  real deny reason. Only allowed/ask outcomes now count toward the ring;
  denied calls keep reporting the true deny reason every time. The guard
  still fires for loops of allowed-but-identical calls (its original
  purpose). Regression-tested.

## 0.2.2 (2026-09-14)

### Fixed

- **expandHome with an empty home mangled `~` patterns.** When `ctx.home` is
  undefined and `HOME` is unset (Windows, scrubbed env), expanding turned
  `~/x` into a relative `x` via path join — a silently wrong pattern match.
  When the home directory is empty, the pattern is now returned unchanged.

### Changed

- README documents `~/.pi/agents/settings.json` as the third settings search
  location (checked by the code but previously undocumented).

## 0.2.1 (2026-09-12)

### Fixed

- **A path exactly equal to the workspace root was classified external.**
  `isExternal` used a prefix check, so `path === cwd` (e.g. reading the project
  root itself) failed the `root + "/"` prefix test and was treated as outside —
  `external_directory {"*":"deny"}` blocked reads of the workspace root. The
  equality case is now explicitly internal. Regression-tested.
- README rule-keys table: `grep`/`find`/`ls` match `input.path` only —
  pattern-only searches have no subject (the table previously said
  "path/glob/pattern", implying patterns were matched).

## 0.2.0 - 2026-08-17

Ask-prompt redesign + session-allow bug fix.

### Added

- "ask" prompts now offer **Allow once / Allow for this session / Add to permanent allowlist / Deny** instead of a bare 3-way choice. "Add to permanent allowlist" writes the exact (tool, subject) `allow` rule into the settings.json that already carries the permission config (creates `<cwd>/.pi/settings.json` if none exists), notifies with the file path, and also covers the rest of the session.
- Long commands/paths in the prompt body are clipped to 120 chars.

### Fixed

- **Multiline commands bypassed every rule (pre-existing security hole).** `wildcardToRegex` built `^.*$` without the `s` flag, so `.` didn't match newlines — heredoc/multi-line bash commands matched NO rule and silently bypassed every ask/deny. `*` now crosses newlines like it crosses `/` (regression-tested).
- **Session promotions could override an explicit deny.** Promotions are now consulted only after deny resolution (tool rule or global `*`), so tightening rules mid-session (re-read from disk on every call) always wins; a promotion only suppresses the ask prompt.
- **Wildcard-bearing subjects are refused by the permanent allowlist.** `git add *` would have been stored as a glob far broader than what the user approved — persistAllowlistRule now returns an error and the call is blocked with the reason.
- **Unparseable settings.json is never overwritten.** The permanent-allowlist writer now aborts with an error instead of silently replacing a corrupt file, and writes atomically (temp file + rename).
- A persisted allow rule is re-appended last (delete+set) so it wins under last-match-wins even when the same key existed earlier.
- Dialog text flattens control characters (newlines/ANSI) from model-controlled commands so the prompt can't be reshaped by command content.
- `join()` is now variadic — the 2-arg version silently dropped the third segment, resolving `~/.pi/agent` to `~/.pi`.

### Changed

- Subject-less tools (no command/path to key on) get only **Allow once / Deny** — no session/permanent remember options, since there is nothing to discriminate between calls.
- `grep`/`find`/`ls` subjects are the `path` param (pattern-only searches are subject-less).

### Fixed (session promotions)

- **Session promotions were lost in production.** "Allow always this session" stored promotions on the rules object, but settings are re-read from disk on every `tool_call` — so each new read produced a fresh object and the promotion never applied (the unit tests passed only because the stub returned the same object). Promotions are now module state keyed by (tool, subject), cleared on `session_start`.
- Dismissing the ask dialog (Esc → `undefined`) now **fails closed** (block) instead of silently allowing. Only an explicit "Allow once"/"Allow for this session"/"Add to permanent allowlist" choice allows.
- A whole-tool string rule (e.g. `"read": "ask"`) is preserved as `"*"` when the permanent-allowlist writer merges a pattern rule into it.

## 0.1.2 - 2026-08-15

Stale-extension-ctx crash fix (same root cause as pi-notify 0.1.1).

### Fixed

- `--yolo`/`--auto` flags captured once at extension load instead of being read
  from the extension API inside the `tool_call` handler. After a session
  replacement or reload the old runner is invalidated and `pi.getFlag` throws;
  a handler firing during teardown crashed the extension. Flags are immutable
  after CLI parse, so the load-time capture is equivalent.

## 0.1.1

- **Fixed: settings.json config now actually works.** The SDK's ExtensionAPI has
  no `getSetting`/`config` (only `registerFlag`/`getFlag` for CLI flags), so the
  previous `pi.getSetting?.("permission")` silently returned undefined and every
  documented rule block was ignored in production. Config is now read directly
  from `.pi/settings.json` → `~/.pi/agent/settings.json` via `readSettingsKey`.
  Tests: 22 → 24.

## 0.1.0

- Initial release.
- Config-driven `allow`/`ask`/`deny` permission rules per tool, with wildcard pattern matching.
- `external_directory` deny-gate for paths outside the project working directory.
- Doom-loop guard (blocks 3rd identical tool call).
- `--yolo` / `--auto` flags to auto-approve `ask` prompts.
- Session-scoped "Allow always" promotion.
- Zero dependencies, plain JS.
