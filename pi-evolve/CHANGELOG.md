## 0.4.2 (2027-01-01)

- **Pi 1.12 compatibility**: guard `before_agent_start` against custom-message
  events (`event.messageType === "custom"`) and events without a string `prompt`
  so `triggerTurn` custom messages skip injection cleanly on Pi 1.0–1.12.
  Preserves OMP compatibility (`import type` only from
  `@earendil-works/pi-coding-agent`, no runtime SDK imports).
- **Pi 1.12 types**: add `details: {}` on early returns in `evolve_reflect` and
  `evolve_save` to satisfy `AgentToolResult`.
- **Typecheck**: add `tsconfig.json`, `typecheck` script (`tsc --noEmit`), and
  `typescript` / `@types/chai` / `@types/mocha` devDependencies; fix strict-null
  assertions in `extensions/test/buffer.test.ts`.
- **Tests**: add `before_agent_start` custom-message / missing-prompt /
  non-string-prompt regression tests; update 5 user-turn test calls to include
  `prompt`; isolate `PI_CODING_AGENT_DIR` in `store.test.ts`'s mocked Munin
  suite so tests never write to `~/.pi/agent/evolve`.

## 0.4.1 (2026-11-17)

- omp (Oh My Pi) install fix: dropped the `withFileMutationQueue` import from
  `@earendil-works/pi-coding-agent` (missing from omp's legacy-pi shim,
  can1357/oh-my-pi#14025) — it was the package's only runtime use of the agent
  SDK, so `@bacnh85/pi-evolve` now loads on both harnesses. The helper is not
  needed here at all: `writeLearning`'s local branch is `mkdirSync` +
  `appendFileSync` + synchronous `capLocal`, which cannot interleave. The
  parallel-save test now drives a real cap rewrite (`localCap` below the write
  count) instead of a no-op one. Fixes #44.

## 0.4.0 (2026-10-10)

- **Deferred tool tier** (ceulen pattern): `evolve_save` (mutation, post-evidence) now register `exposure: "deferred"` — not declared to the model until `tool_search` loads them (they stay callable via `ctx.executeTool`/codemode). `evolve_reflect` (the guidance-prompted entry point) stay direct. The package now force-activates `tool_search` in `session_start` when it defers tools (pi only auto-activates discovery for MCP servers). Unit tests pin the exposure flags and the activation branches.

## 0.3.11 (2026-09-30)

- Trust gate on the local JSONL store: untrusted projects no longer receive (or serve) <cwd>/.pi/evolve/learnings.jsonl — local writes/reads redirect to the agent dir ($PI_CODING_AGENT_DIR/evolve), symmetric on write+read+search. Closes the evolve_save Munin-outage fallback writing into untrusted checkouts.
- Settings memo no longer caches the "no settings file found" case — a settings.json created mid-session (or a different cwd with settings) is honored without restart.
- Removed dead sealedSnapshot module state.

# Changelog

## 0.3.10 (2026-09-28)

- Refactor: the stored-lesson sanitizer (single-line coercion + heading
  marker / blockquote / code-fence stripping) moved from an inline regex
  chain in the tool_result hook (index.ts) into lib/inject.ts as the
  exported `sanitizeStoredLesson`, next to the injection-path sanitizer it
  duplicated. The recall path now shares it, so both prompt-injection
  boundaries are covered by the same tested code.
- Tests: new `sanitizeStoredLesson` suite covering heading, fence,
  blockquote stripping (and preserved `C#`/`#123`/`x > y`), plus
  single-line bounding and empty input.

## 0.3.9 (2026-09-26)

- Changed: first-turn injection grace `FIRST_SEED_GRACE_MS` 800ms → 300ms —
  the largest single term in the measured ~820ms prompt→agent_start window.
  Missing the grace costs one prompt-cache bust at turn 2 (the designed
  fallback), never correctness. Measured during the 2026-09-26 startup
  latency investigation (extensions total ~205ms; model first-token
  dominates).
- Docs: `config.ts` notes that the trust gate assumes `ctx.isProjectTrusted`
  exists (every supported pi version has it); a hypothetical host without the
  API falls through to agent-dir settings/defaults.

## 0.3.8 (2026-09-26)

### Security

- **Settings trust gate (P1).** `readEvolveSettings` read `<cwd>/.pi/settings.json` with no project-trust check, so an untrusted repo could override the user's global `evolve.enabled: false` or set `store: "local"` to steer learning writes into itself (`.pi/evolve/learnings.jsonl` inside the untrusted checkout). The candidate list now mirrors pi-selfskills' `settingsCandidates`: `<cwd>/.pi/settings.json` is only read when the session reports the project trusted (`ctx.isProjectTrusted() === true`, fail-closed); the agent-dir settings (`$PI_CODING_AGENT_DIR/settings.json`, else `~/.pi/agent/settings.json`) are always read. All call sites in `extensions/index.ts` (2 tools, `/evolve` command, all event hooks) now thread the trusted flag from ctx.
- Complements the 0.3.2 cwd `.env*` trust gate on the store path.
- Tests: new `extensions/test/config.test.ts` (malformed JSON → defaults, missing file → defaults, trust gating both ways, `$PI_CODING_AGENT_DIR` fallback + precedence, per-field type guards); existing settings tests updated to present a trusted session. 99 → 109.

## 0.3.7 (2026-09-25)

### Fixed

- **The session's first message no longer waits on Munin.** `session_start` now
  pre-seeds the injection cache in the background while the user types, and the
  first `before_agent_start` races that seed with an 800ms grace budget instead
  of awaiting the full seed deadline (up to 3s). If the grace misses, the turn
  proceeds header-only and the digest lands by turn 2 — one bounded prompt-cache
  bust instead of blocking every fresh session's first send (latency report
  2026-09-24). `injectTimeoutMs` (3s) is unchanged as the seed's internal
  deadline; the user-facing wait is now capped at ~800ms. The pre-seed runs
  only in `injectMode: "recent"` (the digest is prompt-independent there) with
  the session's real cwd + project-trust state; `similar`/`both` modes keep the
  turn-time prompt-aware seed under the same grace race, so a prompt-less
  recent-only digest can never stick in the cache for the similar TTL.
- **`categorizeError` now matches edit errors verbatim from the harness.** The
  regex assumed `old ?text` (optional single space), but pi emits `old_text`
  (snake_case) and other variants (`old text`, `oldtext`, bare `text must be
  unique`, `edits.oldText must match exactly`) — real mismatches fell through
  to `unknown` and the agent got the generic hint instead of the exact-edit
  guidance. Separator is now `[_ ]?` on each `old?text` phrase; the bare
  `text must be unique` alternative is kept. Test covers all five variants.

The first entry above supersedes 0.3.1's synchronous first-turn seeding: the
seed fires at `session_start` (fire-and-forget) and the first turn only waits
up to the new 800ms grace. On an unresponsive Munin backend, versions before
this fix could block the first turn by up to the 3s seed deadline (~3-4s
observed); turns 2+ were never affected.

## 0.3.5 (2026-09-22)

### Fixed

- **Docs (P2):** README/SKILL.md now say **8** error categories (matches code);
  dropped the "long base64 blobs → `[REDACTED]`" claim (digestInput only redacts
  key=value secrets + Bearer headers); SKILL.md says the reflect tool returns the
  **live** trajectory (not "sealed") and **0-3** learnings — tool description at
  index.ts synced to 0-3.
- **Robustness (P2):** `categorizeError` no longer throws on circular/
  unserializable tool_result content — JSON.stringify is wrapped in try/catch and
  falls back to a generic `unknown` category, with a circular-fixture test.

## 0.3.4 (2026-09-21)

### Fixed — `evolve.bufferCap` now actually applies

- **bufferCap wiring (P1):** `TrajectoryBuffer` was constructed with the
  hardcoded default (200) at module load, so the parsed `evolve.bufferCap`
  setting never reached the buffer while `/evolve` displayed it as live. The
  buffer now has `setCap(n)` (clamps to >=1, drops oldest entries on shrink)
  and the `tool_call` hook syncs it from settings before each record, so a
  configured cap (including a mid-session change) takes effect.
- README: `evolve_reflect` description corrected — it returns the **live
  current-buffer** snapshot, not the sealed snapshot.
- Tests: bufferCap respected end-to-end via the real `tool_call` handlers;
  `setCap` unit tests.

## 0.3.3 (2026-09-12)

### Fixed — backend/trust mismatch + plan-mode gate

- **Trusted-flag threading (P1):** `writeLearning`, `readRecentLearnings`, and
  `searchLearnings` decided the backend via `activeBackend()` WITHOUT the
  `trusted` flag, then resolved Munin config WITH it — so a project whose
  Munin credentials live only in `cwd/.env*` was reported as "munin" while
  silently writing to the local JSONL (and reads/searches never touched
  Munin). All three now pass `trusted` through, so the decision and the
  actual backend always agree.
- **Plan-mode gate (P1):** `evolve_save` now refuses to run when the `plan`
  flag is set (same `pi.getFlag("plan")` convention as pi-plan), matching
  what the README always claimed. `evolve_reflect` stays allowed.
- README: stored-fix recall bound corrected from ~1s to 3s (`RECALL_TIMEOUT_MS`).
- Removed the dead `SECRET_KEY_RE` + `void SECRET_KEY_RE;` in buffer.ts — the
  inline regex in `digestInput` is the only live one.

## 0.3.2 (2026-08-19)

### Fixed — Munin credential exfiltration guards (issue #18)

- **cwd `.env*` trust gate:** `MUNIN_BASE_URL`/`MUNIN_API_KEY`/`MUNIN_PROJECT` from the project's `.env`/`.env.local` (including the parent-dir walk) are only read when the project is trusted (`ctx.isProjectTrusted()`). An untrusted checkout can no longer pair its `MUNIN_BASE_URL` with your shell-exported `MUNIN_API_KEY`. All store entrypoints (`activeBackend`, `writeLearning`, `readRecentLearnings`, `searchLearnings`) fail closed (untrusted) by default.
- **Override needs its own key:** a `base_url` tool param without a matching `api_key` is ignored outright — never half-applied against the user's real key. Self-hosted servers keep working by passing `base_url` + `api_key` together.
- **URL shape validation** (mirrors pi-munin's `normalizeBaseUrl`): http(s) only, no embedded credentials, no query/fragment, trailing slash normalized. Malformed URLs fall back to the local JSONL store instead of silently breaking persistence.
- Replaces the earlier host-whitelist approach from this PR, which broke every self-hosted Munin deployment with a silent persistence failure and didn't check the URL scheme.

## 0.3.1 (2026-08-11)

### Fixed — per-turn input latency from uncached, unbounded Munin injection

- `before_agent_start` no longer blocks every message send on a Munin semantic
  search (~2.4s live-measured) + recent fallback. Injection is now
  **non-blocking**: on a cache miss the hook ships the static header at once
  (measured 2ms with a 2s-hanging Munin) and seeds the cache in the background;
  the digest lands for message 2 onward. The Munin round-trip never blocks the
  Enter→display path.
- The background seed fetch is bounded by a single 3s deadline shared across
  the similar-search and recent-fallback calls. If the search burns the
  deadline, the recent fallback still gets a fresh 1s budget so a slow search
  can't starve it. Results are cached with a 5-min TTL.
- Cache correctness (reviewer-driven): `evolve_save` invalidates the cache so
  a just-saved learning is injectable next turn; `session_start` resets it; the
  cache key now includes `injectMode`/`maxInject`/`store` so a mid-session config
  edit misses the cache. Timeout-tainted results get a 30s TTL (self-healing);
  real results (incl. genuine empties) get the full 5 min — only the source
  that *produced* the final learnings taints the TTL.
- New test-only exports `_setInjectTimeoutForTest` / `_seedInFlightForTest`;
  tests 83 → 88.

## 0.3.0 (2026-08-11)

### Added — tool-error triage: detect issues + propose fixes

- **Inline error hints (Layer 1).** When a tool call errors, the `tool_result`
  is augmented with an actionable diagnosis (`path_not_found` → "Discover the
  exact path with find first"). Categorizer upgraded from the 6-bucket
  `{category}` shape to pi-model-tools' 9-bucket (now 8 — see 0.3.5 docs fix) `{category, hint}`
  (`edit_mismatch`/`rate_limit`/`timeout`/`validation`/`path_not_found`/
  `tool_not_found`/`api_error`/`unknown`), with `edit_mismatch` precedence.
- **Stored-fix recall (Layer 2).** On error, searches stored recovery learnings
  by the error text (Munin semantic search or local keyword rank) and appends
  `📚 Prior fix for similar issue: ...` — best-effort, bounded by a ~1s race so
  it never blocks the tool result.
- **Repeat escalation (Layer 3).** Same `{tool, category}` ≥2× → escalation
  suffix (`You've hit X on Y N× — try a different approach`). Per-session map,
  cleared on `session_start`.
- **Plan-mode awareness (Layer 4).** Reads pi-plan's `plan` flag
  (cross-extension `pi.getFlag`); in plan mode the `edit_mismatch` hint defers
  ("note the exact text; apply the edit when you exit plan mode") and the
  auto-reflect nudge says to save learnings after exiting plan mode.
- **New settings:** `errorTriage` (master switch, default true) and
  `recallStoredFixes` (Layer 2 toggle, default true).
- Hints recorded on trajectory entries and surfaced in `evolve_reflect`.
- Tests: 70 → 79.

## 0.2.1 (2026-08-11)

### Fixed

- **Munin writes now actually work.** `writeLearning` passed `tags` to the Munin
  SDK as a comma-joined string, but the SDK requires an **array** (it calls
  `tags.join()`), so every Munin store threw `(tags || []).join is not a
  function` and `evolve_save` silently fell back to local JSONL — even with
  Munin configured. Tags are now split into an array for the Munin path
  (local JSONL keeps the compact string).
- **Munin creds resolve from subdirectories.** `loadMuninEnv` now walks parent
  directories to find the project root's `.env.local` (session cwd inside a
  package dir previously missed root creds and fell back to local).
- New regression test: Munin store() rejects string tags (mimics the real SDK
  contract). Tests: 69 → 70.

## 0.2.0 (2026-08-11)

### Added (v0.2 — similarity-keyed injection + auto-reflect)

- **`injectMode` setting** (`"recent" | "similar" | "both"`, default `"both"`):
  learnings are now retrieved by **similarity to the user's prompt** (via
  `event.prompt` in `before_agent_start`) instead of always the recent tail.
  Munin uses the semantic `search` action; the local JSONL path uses
  keyword-overlap ranking (`searchLearnings` / `rankLocal`). Falls back to
  recent when similar returns nothing.
- **`autoReflect` setting** (default `true`): when `agent_end` seals a buffer
  showing a recovery pattern (error → later ok on the same tool), pi-evolve
  fires a best-effort UI nudge suggesting `evolve_reflect`.
- **New tests**: similarity ranking, injectMode=similar injection, similar→recent
  fallback, auto-reflect nudge on/off, Munin search path (68 total).

## 0.1.1 (2026-08-11)

### Fixed (review-hardening, 3 reviewer rounds → PASS)

- **CRITICAL: settings now actually work.** `readSettings` used non-existent
  `pi.getSetting`/`pi.config` (the SDK has neither — only `registerFlag`/`getFlag`
  for boolean/string CLI flags), so every documented config knob silently fell
  back to defaults. Settings are now read directly from `.pi/settings.json`
  → `~/.pi/agent/settings.json` via new `extensions/lib/config.ts`.
- **Correct tool-call pairing for parallel calls.** `markResult` now matches by
  `event.toolCallId` (present on tool_call/tool_result) before falling back to
  tool name — out-of-order results for parallel same-tool calls are no longer
  misattributed.
- **Secret redaction balanced.** Redacts key=value/header-style secrets only
  (JSON keys, `API_KEY=`, `Bearer`), including space-containing values and
  base64 Bearer tokens (`+`/`=`), without mangling prose mentions of
  "password"/"secret"/"token".
- **Prompt-injection defense on injected learnings.** Stored learnings are
  framed as reference data, collapsed to single lines, and stripped of markdown
  structural characters (heading-position `#`, line-start `>`, code fences) —
  including in `anchors`. Legitimate `C#`/`#123`/`x > y` text is preserved.
- **Lossless multi-line round-trip.** Internal newlines in trigger/lesson/
  anchors collapse to spaces at storage, so write→read→inject never truncates.
- **Munin write failures degrade gracefully.** `evolve_save` falls back to
  local JSONL on `auto` when Munin throws; forced `munin` returns a structured
  error instead of crashing the tool.
- **Cross-session isolation.** Buffer/seal/counters reset on `session_start`
  (new/resume/fork) so prior-session digests never leak.
- **Inject digest bounded even for tiny budgets** (returns empty rather than
  negative-slice garbage); surrogate pairs never split on truncation.
- **18 new tests** (60 total) incl. mocked-Munin write/read/shape/failure paths.

## 0.1.0 (2026-08-11)

### Added

- **Initial release of `@bacnh85/pi-evolve`.** Trajectory-based self-learning loop
  for the Pi coding agent — the active capture/reflect/consolidate/inject half of
  agent self-improvement, complementing pi-munin (passive storage).
- **Automatic trajectory capture** via Pi SDK hooks: `tool_call` records tool +
  redacted input digest; `tool_result` marks ok/error with a 6-bucket category;
  `turn_end` records usage; `agent_end` seals the snapshot.
- **`evolve_reflect` tool** — returns the sealed trajectory snapshot + a prompt
  skeleton for the model to extract 0-3 structured learnings
  (`strategy` / `recovery` / `optimization`).
- **`evolve_save` tool** — persists a learning to Munin (tag `type:learning`)
  or a local JSONL fallback at `.pi/evolve/learnings.jsonl` (capped at 500).
- **Automatic injection** — `before_agent_start` prepends a compact
  "Recent Learnings" digest (last N, bounded) + the pi-evolve usage header.
- **`/evolve` command** — status: buffer size, last seal, learnings written,
  active store backend.
- **Configurable** via the `evolve` settings.json key (`enabled`, `autoInject`,
  `maxInject`, `store`, `bufferCap`, `localCap`).
- **Secret redaction** in input digests (API keys, tokens, Bearer headers,
  long base64 blobs → `[REDACTED]`).

### Design

- Implements the *Trajectory-Informed Memory Generation* pattern
  (arXiv:2603.10600) within the *Scaffolding Improvement / Memory* axis of the
  self-improving-agents taxonomy (arXiv:2607.13104).
- Reuses pi-munin as its persistence layer (does not reimplement storage);
  degrades to a local JSONL store when Munin is not configured.
- No new runtime dependencies beyond the optional `@kalera/munin-sdk` peer.
