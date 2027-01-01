# Changelog

## 0.10.2 (2027-01-01)

- Security fix: enforce fail-closed project trust checks (`extensions/lib/trust.ts`, matching Pi's `ProjectTrustStore` and `ceulen`'s `settings-io.ts`) before loading repo-local `.env.local`/`.env` in `loadDotenvValues()` and the worker spawn environment (`extensions/worker.ts`). Untrusted, missing, corrupt, non-object, or symlink-escaped `trust.json` entries ignore cwd dot files while still loading global agent-dir dot files.
- Add `tsconfig.json` and `typecheck` script (`tsc --noEmit`) with `typescript`, `@types/chai`, and `@types/mocha` devDependencies; refresh lockfile to `@earendil-works/pi-coding-agent@1.12.0`.

## 0.10.1 (2026-11-01)

- `PI_SERENA_DIRECT_ACTIVATE=0` opts out of the direct-activation fallback (restricted `--tools`/`defaultTools` sessions where re-adding serena tools is unwanted).

- Fix (issue #49): Serena unreachable in sessions without tool_search. All serena tools register deferred, but tool_search is off by default in pi (no MCP, no defaultTools override) — so in default sessions the tools were never discoverable, the Serena-first guidance never injected (measured 2/87 sessions), and strict-mode miss blocking never engaged. session_start now detects the missing-discovery case and activates the registered serena_* tools directly (pre-deferred-tier behavior). Sessions with tool_search keep the token-light deferred tier unchanged. The guidance and strict-miss gates remain activation-keyed (isSerenaActive), so plan mode stays exempt; restricted `--tools`/`defaultTools` sessions are NOT exempt by default — the fallback cannot distinguish them from default sessions, so set `PI_SERENA_DIRECT_ACTIVATE=0` there.

## 0.10.0 (2026-10-10)

- **Deferred tool tier** (ceulen pattern): all 20 `serena_*` tools now register `exposure: "deferred"` — not declared to the model until `tool_search` loads them (they stay callable via `ctx.executeTool`/codemode). The package now force-activates `tool_search` in `session_start` when it defers tools (pi only auto-activates discovery for MCP servers). Unit tests pin the exposure flags and the activation branches. `isSerenaActive` now also matches an active `tool_search`, so the Serena-first guidance and strict-mode miss blocking keep working while serena tools are deferred (until loaded).

## 0.9.21 (2026-09-30)

- Fix: the `/serena-dashboard` handler wraps its worker request in try/catch — a worker spawn failure now surfaces as an error notification instead of an unhandled command rejection. Catch-block message wording is a reconstruction (mirrors `/serena-restart`'s error shape); the original hunk was lost to an accidental checkout before commit and could not be recovered byte-exact. Verified against Pi SDK 0.99.2.

## 0.9.20 (2026-09-30)

### Fixed

- **Neutral timeout message for mutating tools**: the thrown worker-timeout
  error told users to "retry if needed", which invites double-apply for
  mutators (auto-retry is deliberately withheld from them). The message now
  says: verify state before retrying — a write action may have partially
  applied.
- **Stale/contradictory README claims**: the timeout section no longer says
  all worker-routed tools retry once — retry is read-only actions only;
  mutators surface the timeout. The `serena_restart_language_server`
  sentence now notes the JetBrains-backend "not applicable" exception instead
  of contradicting the line above it.

### Removed

- **Dead `"timeout"` error-type path**: Python `classify_error` never returns
  `"timeout"`, so the `errorType === "timeout"` response branch in
  `callWorkerAction` and the `ERROR_HINTS.timeout` entry were unreachable.
  Deleted both; retries are driven solely by the thrown-message heuristic in
  `shouldRetryAfterTimeout` (now accepting only `errorMessage`).

## 0.9.19 (2026-09-28)

### Fixed

- **Blind retry could double-apply mutations**: `callWorkerAction`'s
  retry-once applied to every action, but a timed-out mutator
  (`replace_symbol_body`, `insert_*`, `rename_symbol`, `safe_delete_symbol`,
  `replace_content`, …) may have already applied before the worker was
  killed — retrying it double-applies. Retry is now gated to read-only
  actions (`READ_ONLY_WORKER_ACTIONS`: symbols overview, find_symbol,
  find_referencing_symbols, find_declaration, find_implementations,
  search_for_pattern, get_diagnostics_for_file, config,
  check_onboarding_performed, status, list_tools); mutating actions surface
  the timeout error without retry.

## 0.9.18 (2026-09-26)

### Fixed

- **README retry claim scoped**: "retries transient worker timeout/restart
  failures once" is true only for tools routed via `callWorkerAction`;
  `serena_status`, `serena_list_tools`, and `/serena-dashboard` call the
  worker directly with no retry. README now says so.
- Cleanup: deleted the unused `export { truncateText, OUTPUT_MAX_BYTES,
  OUTPUT_MAX_LINES }` re-export from `extensions/index.ts` (tests import
  these from `./lib/truncate` directly; nothing imported them from the
  entry).

## 0.9.17 (2026-09-24)

### Fixed

- **Serena-first guidance never injected**: the `before_agent_start` gate read
  `event.systemPromptOptions.selectedTools`, which never contains
  extension-registered tools — so `serena_find_symbol` was never found and the
  guidance system prompt was never appended. The gate now uses
  `pi.getActiveTools()` (the same live registry the `tool_call` hook already
  uses), extracted into the exported pure predicate `isSerenaActive` in
  `lib/guidance.ts`.
- **`tool_call` gate routed through `isSerenaActive` too** (review round 2):
  it still inlined `activeTools.includes("serena_find_symbol")`; both gates now
  share the one predicate. Handler-wired tests pin the `before_agent_start`
  behaviour with a fake `pi` whose `getActiveTools()` returns/omits
  `serena_find_symbol`.

## 0.9.16 (2026-09-21)

### Fixed

- **All Serena tools now truncate oversized output.** `callWorkerAction` (the
  path behind every registered Serena tool) returned `resultText(response)`
  untruncated — only `serena_status` and `serena_list_tools` applied
  `truncateText`, so oversized `serena_find_symbol` / search results entered
  context unbounded. Output is now capped at 2,000 lines / 50KB on the main
  tool path, as the README promises.
- **`truncateText` now appends the truncation marker on the line-only path**
  (input ≤50KB but >2,000 lines) — previously the output was silently cut
  with no indication.
- **Requests enqueued while `stop()` awaits the shutdown ack no longer hang.**
  `processQueue` early-returns while `stopping`, so a request that arrived
  during the up-to-2s shutdown-ack window sat in the queue forever;
  `stop()` now drains the queue again in its `finally` block, rejecting such
  requests with "Serena worker stopped".

## 0.9.15 (2026-09-12)

### Fixed — restart robustness

- **`/serena-restart` and the `serena_restart_worker` tool no longer throw
  raw errors when Serena's Python is not installed.** Both entry points call
  `restart()`, which spawns eagerly and throws synchronously from
  `ensureStarted()` ("Could not find Serena Python…"). Both are now wrapped:
  the command surfaces the message via `ctx.ui.notify` (error), the tool
  returns it as the tool result — and both still succeed normally when Python
  IS present.
- **`session_shutdown` cleanup can no longer throw:** the finally-block's
  `ctx.ui.setStatus("serena", undefined)` now runs behind an optional-chain +
  try/catch — the ctx may already be stale/tearing down during shutdown.
- README tool list now includes `serena_restart_worker` (20 registered, 19
  were listed).

## 0.9.14 (2026-08-30)

### Changed

- Trimmed static prompt overhead ~1,100 tokens/turn: deduped the
  `context` param 11-context enum (was repeated in all 19 tool schemas via
  shared constants), removed 18 redundant promptSnippet/promptGuidelines
  pairs (kept the 2 restart cross-references), tightened
  search_for_pattern/replace_content/project/timeout/max_answer_chars
  descriptions. No tool, parameter, or default changed.

## 0.9.13 (2026-08-27)

### Changes

- Removed the `[serena-reminder]` semantic-miss steering. The reminder fired on
  2 heuristic "misses" (raw code read or semantic code search while Serena tools
  were active) and interrupted the agent with a steer message that spawned a
  new turn — noisy for capable models (GLM/router glm-cn) and over-firing on
  non-semantic greps (`--include="*.ts"` glob flags counted as searched code
  files).
- Kept: `SERENA_FIRST_GUIDANCE` system-prompt injection (every session, zero
  interruptions) and opt-in `PI_SERENA_STRICT=1` / `PI_SERENA_STRICT_MISSES=1`
  in-band blocking — strict mode remains the enforcement path.
- Removed env knob: `PI_SERENA_REMIND_ON_FIRST_MISS` (and the unused
  `PI_SERENA_SKIP_SEMANTIC_MISS_MODELS` model skip-list).
- Fixed the detector false positive: `--include=`/`--exclude=` glob flags are
  stripped before the code-extension test, so `grep -rn x --include="*.ts"
docs/` is no longer flagged as a semantic code search.

## 0.9.12 (2026-08-06)

### Fixes

- Third review round on the JetBrains work, all findings addressed:
  - `_jb_find_declaration` stage 1 now wraps the plugin-client call in
    `contextlib.redirect_stdout(sys.stderr)`, matching every other serena-agent
    interaction in the bridge. Prevents a stray `print()` in the plugin-client
    path from corrupting the stdout JSON-line protocol.
  - `serena_get_diagnostics_for_file` under the JetBrains backend now reports
    `errorType: serena_error` instead of `language_server_error`, so the error
    no longer suggests restarting the language server (which is not applicable
    to the JetBrains backend).
  - New tests assert that each `_jb_declaration_regexes` pattern contains
    exactly one capturing group (a second group would make
    `find_text_coordinates` raise ValueError and silently disable the
    find_declaration stage-2 fallback), and that the patterns match their
    intended declaration shapes (keyword-anchored, method definition vs call
    site, bare fallback).

## 0.9.11 (2026-08-06)

### Fixes

- Reviewer findings on the 0.9.9/0.9.10 JetBrains work, all addressed:
  - `serena_find_declaration` stage-1 no longer picks an arbitrary symbol when
    the name-path *pattern* matches multiple symbols. It now requires a single
    match or exactly one exact name-path match (`_jb_pick_unique_symbol`);
    otherwise it falls through to the regex stage, which enforces uniqueness,
    so an ambiguous name returns an `Error:`-prefixed failure instead of a
    wrong declaration position as a success.
  - Stage-1 plugin/client errors are now logged to stderr before falling back
    to the regex stage, so a real plugin failure is observable instead of
    silently swallowed.
  - The "resolvable reference" detection (regex landed on the declaration
    itself) now matches the plugin's error text tolerantly
    (`_jb_is_declaration_position_error`, case-insensitive regex covering
    "not ... resolvable", "may not be on", "is a declaration", "declaration
    itself") instead of a fragile exact substring, since the wording is
    plugin-server-side and may vary across plugin versions.
  - Synthesized declaration results now include the `type` field (from the
    plugin response, or `"unknown"` in the regex fallback), matching the
    shape of `jet_brains_find_declaration`'s normal output.
  - New unit tests cover the decision helpers (`_jb_pick_unique_symbol`
    ambiguity handling and `_jb_is_declaration_position_error` phrasing
    variants) as TS mirrors of the Python logic.

## 0.9.10 (2026-08-06)

### Fixes

- Non-ASCII tool output is no longer garbled on hosts whose default locale is
  not UTF-8. The bridge's `respond()` now serializes responses with
  `ensure_ascii=True`, keeping the stdout wire format pure ASCII regardless of
  the host locale. Node reads the worker stdout as UTF-8, and `JSON.parse`
  decodes the `\uXXXX` escapes back to the original characters. Previously
  `ensure_ascii=False` wrote raw non-ASCII bytes that Python's `sys.stdout`
  encoded with the locale codec, garbling code-context snippets (e.g. from
  `find_referencing_symbols`) on `C`/`cp1252` locales. macOS is unaffected
  (UTF-8 by default).
- `serena_find_declaration` under the JetBrains backend now resolves the
  symbol's exact location via the plugin client (`find_symbol` with
  `include_location=True`), which handles class fields/properties and other
  ambiguous names that the regex fallback missed (e.g. a field appearing
  multiple times in a file). Previously such names returned a bare
  `ValueError: ...` string misclassified as a success result. All failure paths
  now return `Error:`-prefixed strings so the caller classifies them as
  failures.

## 0.9.9 (2026-08-06)

### Fixes

- JetBrains backend (`SERENA_LANGUAGE_BACKEND=JetBrains`): the `serena_*` tools
  are now transparently routed to Serena's active `jet_brains_*` variants
  instead of failing with "tool not active". Serena's internal `jetbrains` mode
  excludes the LSP-flavored tools (`find_symbol`, `get_symbols_overview`,
  `find_referencing_symbols`, `rename_symbol`, `safe_delete_symbol`), so the
  Python bridge remaps the pi-facing tool names and parameters when the backend
  is JetBrains:
  - `serena_get_symbols_overview` → `jet_brains_get_symbols_overview`
  - `serena_find_symbol` → `jet_brains_find_symbol` (LSP-only `include_kinds`/
    `exclude_kinds`/`substring_matching` dropped)
  - `serena_find_referencing_symbols` → `jet_brains_find_referencing_symbols`
    (LSP-only `include_kinds`/`exclude_kinds` dropped)
  - `serena_find_declaration` → `jet_brains_find_declaration` (the JetBrains
    variant requires a one-group regex; the bridge tries declaration-context
    regexes in order and, when the regex lands on the declaration itself,
    returns the matched position)
  - `serena_find_implementations` → `jet_brains_find_implementations`
  - `serena_rename_symbol` → `jet_brains_rename`
  - `serena_safe_delete_symbol` → `jet_brains_safe_delete` (`name_path_pattern`
    mapped to `name_path`)
  - `serena_get_diagnostics_for_file` and `serena_restart_language_server` have
    no JetBrains counterpart (no `jet_brains_run_inspections` in serena-agent
    1.2.0) and now return a clear "not applicable to the JetBrains backend"
    message.

  The LSP backend path is unchanged (remap tables are a no-op). The remap
  tables live in `worker.ts` as exported TS constants, are interpolated into the
  bridge as JSON, and are covered by 8 new unit tests.

## 0.9.8 (2026-08-06)

### Improvements

- `SERENA_*` configuration variables (`SERENA_LANGUAGE_BACKEND`,
  `SERENA_BRIDGE_WEB_DASHBOARD`, `SERENA_BRIDGE_OPEN_DASHBOARD`, ...) are now
  resolved from project/global dot files as well as the process environment:
  process env → `<cwd>/.env.local` → `<cwd>/.env` → Pi global config
  `.env.local`/`.env` (under `$PI_CODING_AGENT_DIR` or `~/.pi/agent`), matching
  the pi-web/pi-munin env-discovery chain. First dot file wins; process env is
  never overridden. Values are captured at worker spawn, so a worker restart
  (`/serena-restart`) is required after editing dot files.

## 0.9.7 (2026-08-06)

### Improvements

- Added `SERENA_LANGUAGE_BACKEND` env var (`LSP` default, `JetBrains`) to select
  Serena's code-intelligence backend at worker startup, via config. The `JetBrains`
  value requires the Serena JetBrains Plugin and the project open in the IDE; the
  backend is fixed for the session and needs a worker restart (`/serena-restart`)
  to change. Per-project `project.yml` overrides continue to be honored by Serena.

## 0.9.6 (2026-08-05)

### Improvements

- Patch version bump for release sync and package documentation update.

All notable changes to `pi-serena` will be documented in this file.

## 0.9.5 (2026-07-31)

### Shared Python worker across parent and in-process subagents

The `SerenaWorkerClient` Python process is now a **module-level singleton**
instead of a factory-closure variable. Previously, every in-process child
session that loaded pi-serena (e.g. via pi-subagent's new inherit-by-default
mode) spawned its own Python worker that leaked on child dispose — there was no
shutdown path for the closure-scoped instance. One worker now serves the parent
and all children.

The `session_shutdown` hook keeps its original stop-on-all-reasons behavior —
it fires only on parent lifecycle events (reload/quit/new/fork/resume), never on
child `dispose()` (verified: AgentSession.dispose() invalidates the extension
runner but does not emit session_shutdown). So children reuse the shared worker
without risk of killing it, and reload cleanly stops the old worker before the
reloaded module spawns a fresh one.

## 0.9.4 (2026-07-30)

### Improvements

- Patch version bump for release sync and package documentation update.

## 0.9.3 (2026-07-24)

### Fixes

- Fixed symbol key auto-repair for `name_path` vs `name_path_pattern` schema drift.
- Restored diagnostics handling and hardened worker shutdown lifecycle.

## 0.9.0 (2026-07-16)

### Features

- Added `serena_restart_worker` tool and enhanced status output.
- Surfaced exact error tracebacks from `get_diagnostics_for_file`.

## 0.8.3 (2026-07-10)

### Features

- Initial release of `pi-serena` semantic code tools extension via persistent TypeScript worker.
