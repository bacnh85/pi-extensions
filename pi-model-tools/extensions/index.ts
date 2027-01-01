import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve as resolvePath } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createLocalBashOperations,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  isRecord,
  detectFamily,
  type ModelFamily,
  repairEnabled,
  reasoningStripEnabled,
  maxErrorHistory,
  autoBlockAfterReminders,
  blockDangerousEnabled,
} from "./lib/model-detection.ts";
import { repairToolArguments, type RepairKind } from "./lib/tool-input-repair.ts";
import {
  stripReadContamination,
  computeRetryEdit,
  nearestBlock,
  parseFailedEditIndex,
  isEditMismatchError,
  stripBom as stripBomStr,
  normalizeToLF,
} from "./lib/edit-repair.ts";
import { parsePatch, applyPatchToFiles, PatchParseError } from "./lib/apply-patch.ts";
import { stripReasoningContent, cleanLeakedContentFromMessages, appendGuidanceToLastUserMessage, tailIsPlainUserPrompt } from "./lib/reasoning-content.ts";
import {
  looksLikeCodePath,
  isSemanticMissToolCall,
  missedDedicatedTool,
  suggestBestSerenaCommand,
  categorizeToolError,
  detectReasoningRejection,
  checkDangerousCommand,
  type ErrorInfo,
  type ErrorCategory,
} from "./lib/shell-helpers.ts";
import { debugLog, logWarn } from "./lib/logger.ts";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";

import {
  MINIMAL_SYSTEM_PROMPT,
  BOOTSTRAP_TOOLS,
  anchorEnabled,
  isAnchorTarget,
  hasPromotionSignal,
  dshBootstrapTools,
  weNeedDirectiveEnabled,
  WE_NEED_DIRECTIVE,
} from "./lib/ds-anchor.ts";
import { createStrReplaceEditorToolDefinition } from "./lib/str-replace-editor.ts";
import {
  registerZaiAnthropicProvider,
  applyFastModeHeaders,
  applyFastModeBody,
  zaiAnthropicBaseUrl,
  PROVIDER_ID,
} from "./lib/zai-anthropic.ts";
import { throttleZaiDispatch } from "./lib/zai-throttle.ts";
import {
  applyZcodeSigningHeaders,
  getZcodeSigningManager,
  pickZcodeCredential,
  zcodeSigningEnabled,
} from "./lib/zcode-signing.ts";
import {
  deepSeekSelectionGuidance,
  clearGuidanceCache,
  runTaskFirstToolHint,
  readUncertainPathHint,
  githubCloneFirstToolHint,
  applyPatchPreferenceGuidance,
  selectionGuidanceEnabled,
  strictSerenaEnabled,
  firstToolHintsDisabled,
  superPowerModeEnabled,
  superPowerPromptContent,
} from "./lib/guidance.ts";
import {
  autoBgEnabled,
  autoBgThresholdSecs,
  bashAutoBgClause,
  wrapWithAutoBg,
  abortAllBgJobs,
  setBgDeliveryEnabled,
  bgJobCount,
} from "./lib/bash-auto-bg.ts";

function addReadDefaults(args: unknown): unknown {
  if (!isRecord(args)) return args;
  if ((args.offset !== undefined) === (args.limit !== undefined)) return args;
  const defaults = args.limit !== undefined ? { offset: 1 } : { limit: 2000 };
  const note = args.limit !== undefined
    ? "Note: offset was not provided; defaulted to 1."
    : "Note: limit was not provided; defaulted to 2000 lines.";
  const out = { ...args, ...defaults } as Record<string, unknown>;
  // Non-enumerable so host-side schema validation of prepared args (which
  // walks enumerable keys) never rejects the marker; execute still reads it
  // via property access. JSON-cloning hosts drop it silently — the note is
  // cosmetic, so that degrades gracefully.
  Object.defineProperty(out, "__mtReadNote", { value: note, enumerable: false, configurable: true });
  return out;
}

function appendReadNote(result: any, note: unknown) {
  if (typeof note !== "string" || !note) return result;
  return { ...result, content: [...(Array.isArray(result?.content) ? result.content : []), { type: "text", text: note }] };
}

// Strip read-tool contamination notices from an edit's oldText fields. Mutates
// in place and reports whether anything changed.
function decontaminateEditArgs(args: any): boolean {
  if (!isRecord(args)) return false;
  const hasOld = Array.isArray(args.edits)
    ? args.edits.some((e: any) => isRecord(e) && typeof e.oldText === "string")
    : typeof args.oldText === "string";
  if (!hasOld) return false;
  let changed = false;
  const clean = (s: string): string => {
    const r = stripReadContamination(s);
    if (r.changed) changed = true;
    return r.text;
  };
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) if (isRecord(e) && typeof e.oldText === "string") e.oldText = clean(e.oldText);
  }
  if (typeof args.oldText === "string") args.oldText = clean(args.oldText);
  return changed;
}

// Locate the file, read it, and report its (BOM-stripped, LF-normalized)
// content for trim-tolerant retry. Returns null on any I/O problem.
async function readFileForRetry(filePath: string, cwd: string): Promise<string | null> {
  const abs = resolvePath(cwd, filePath);
  try {
    const buf = await readFile(abs);
    return normalizeToLF(stripBomStr(buf.toString("utf-8")));
  } catch {
    return null;
  }
}

function wrapToolDefinition(base: any, factory: (cwd: string) => any, shouldRepair: () => boolean, onRepair: (toolName: string, repairs: readonly RepairKind[]) => void, editMismatchCounts?: Map<string, number>, activeToolNames?: () => readonly string[]): any {
  return {
    ...base,
    prepareArguments(args: unknown) {
      let prepared = base.prepareArguments ? base.prepareArguments(args as never) : args;
      if (shouldRepair()) {
        const repaired = repairToolArguments(base.name, base.parameters, prepared);
        if (repaired.repaired) { onRepair(base.name, repaired.repairs); prepared = repaired.args; }
      }
      // Strip read-tool contamination from edit oldText (always on — it's a
      // safe, deterministic fix for the documented mismatch root cause).
      if (base.name === "edit" && isRecord(prepared)) {
        if (decontaminateEditArgs(prepared)) {
          onRepair(base.name, ["read-notice-stripped"]);
        }
      }
      return base.name === "read" ? addReadDefaults(prepared) : prepared;
    },
    async execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
      const cwd = ctx?.cwd || process.cwd();
      const freshDef = factory(cwd);
      const readNote = base.name === "read" && isRecord(params) ? params.__mtReadNote : undefined;
      if (isRecord(params)) delete params.__mtReadNote;

      if (base.name !== "edit") {
        try {
          const result = await freshDef.execute(toolCallId, params, signal, onUpdate, ctx);
          return base.name === "read" ? appendReadNote(result, readNote) : result;
        } catch (err: any) {
          // Session mining: "(no output) / Command exited with code 1" after a
          // search reads as a crash, so models retry the same command. Annotate
          // it as a no-match result — but only for search-like commands; for
          // predicates (git diff --quiet, test -f, kill -0) exit 1 IS the answer.
          const message: string = err?.message ? String(err.message) : "";
          const command = typeof params?.command === "string" ? params.command : "";
          if (base.name === "bash" && /\b(rg|grep|find|fd|ls|which|whereis|ag|ack)\b/.test(command) && /^\(no output\)\s*\n*\s*Command exited with code \d+/.test(message)) {
            throw new Error(`${message}\n\nNote: no output with a non-zero exit usually means the search/lookup found no matches — change the pattern or tool instead of retrying the same command.`);
          }
          throw err;
        }
      }

      // edit: try once; on a match-failure, retry once with trim-tolerant
      // matching (copying actual file bytes) before giving up with a richer
      // error that shows the nearest region.
      // No-op guard: oldText === newText produces zero change; the core only
      // reports it post-hoc as "might indicate special characters". Fail fast
      // with the index so the model fixes targeting instead of re-sending.
      const noopIdx = (Array.isArray(params?.edits) ? params.edits : typeof params?.oldText === "string" ? [{ oldText: params.oldText, newText: params.newText }] : [])
        .findIndex((e: any) => isRecord(e) && e.oldText === e.newText);
      if (noopIdx !== -1) throw new Error(`edits[${noopIdx}] is a no-op: oldText equals newText. The replacement produces no change — check which region you meant to target.`);
      try {
        const result = await freshDef.execute(toolCallId, params, signal, onUpdate, ctx);
        editMismatchCounts?.delete(resolvePath(cwd, typeof params?.path === "string" ? params.path : ""));
        return result;
      } catch (catchedErr: any) {
        let err: any = catchedErr;
        const initialMessage: string = err?.message ? String(err.message) : "";
        if (!isEditMismatchError(initialMessage)) throw err;

        const filePath = typeof params?.path === "string" ? params.path : "";
        if (!filePath) throw err;
        const fileContent = await readFileForRetry(filePath, cwd);
        if (fileContent === null) throw err;

        const edits: { oldText: string; newText: string }[] = Array.isArray(params?.edits) && params.edits.length > 0
          ? params.edits
          : (typeof params?.oldText === "string" ? [{ oldText: params.oldText, newText: params.newText }] : []);
        if (edits.length === 0) throw err;

        const retry = computeRetryEdit(fileContent, edits, parseFailedEditIndex(initialMessage));
        if (retry) {
          // Rebuild oldText from the file's real bytes (real indentation) so the
          // core exact matcher succeeds; keep the model's newText as-is.
          const fixedParams = { ...params };
          if (Array.isArray(fixedParams.edits)) fixedParams.edits = retry.fixedEdits;
          else fixedParams.oldText = retry.fixedEdits[0].oldText;
          onRepair(base.name, ["trim-match-retry"]);
          try {
            return await freshDef.execute(toolCallId, fixedParams, signal, onUpdate, ctx);
          } catch (retryErr: any) {
            // A failed trim-retry is still a miss — fall through to the
            // unresolvable path below so it counts toward escalation.
            err = retryErr;
          }
        }

        // Unresolvable: enrich the error with the nearest region so the model
        // can copy verbatim on the next turn. categorizeToolError checks
        // edit_mismatch before rate_limit/timeout for the edit tool, so a snippet
        // containing 'timeout'/'429' cannot misclassify this.
        const message: string = err?.message ? String(err.message) : "";
        const failing = edits[Math.min(parseFailedEditIndex(message), edits.length - 1)];
        const nearest = failing ? nearestBlock(fileContent, stripReadContamination(failing.oldText).text) : "";
        // Session mining: 26% of mismatches fail again on retry (wrong content,
        // not whitespace). Escalate after the FIRST miss on the same file — the
        // trim-tolerant retry has already run by this point, so a second exact-
        // match attempt almost never recovers (2026-09: 8/8 next-call success
        // after the nudge; max observed retry depth 3 when gated at 2).
        const misses = editMismatchCounts ? (editMismatchCounts.get(resolvePath(cwd, filePath)) ?? 0) + 1 : 1;
        editMismatchCounts?.set(resolvePath(cwd, filePath), misses);
        const escalate = misses >= 1 && (!activeToolNames || activeToolNames().includes("apply_patch"))
          ? `\n\nedit has failed ${misses}× on this file. Switch to apply_patch with a small V4D diff (context + -/+ lines) — it does not require exact oldText.`
          : "";
        throw new Error(nearest ? `${message}\n\n${nearest}${escalate}` : `${message}${escalate}`);
      }
    },
  };
}

export default function (pi: ExtensionAPI) {
  // GLM Coding Plan via the Anthropic endpoint (ZCode parity). Registered
  // unconditionally — `apiKey: "$ZAI_ANTHROPIC_API_KEY"` makes /login
  // auto-available; the key resolves from auth.json or env at request time.
  registerZaiAnthropicProvider(pi);

  let repairThisTurn = false;
  let hasErrorThisTurn = false;
  let lastErrorInfo: ErrorInfo | null = null;
  let remindedThisTurn = false;
  let sessionModel: { provider?: string; id?: string } | undefined;
  let activeFamily: ModelFamily | null = null;
  let turnCounter = 0;
  const cacheStats = { input: 0, cacheRead: 0, cacheWrite: 0, hitTurns: 0, missTurns: 0 };
  // Per-turn dynamic guidance (error notes, first-tool hints, periodic
  // reinforcement) stashed here and appended to the CURRENT user message by
  // before_provider_request — never the system prompt (the cache head).
  let pendingGuidance: string | undefined;

  // DeepSeek v4 Pro minimal-mode anchor (two-phase bootstrap) state.
  // Invariant: anchorBootstrapping = anchorReady && !anchorPromoted && target.
  let anchorReady = false;
  let anchorPromoted = false;
  let anchorRunActive = false;
  let anchorInspectedCount = 0;
  let anchorWarned = false;
  // Last-known thinking level (thinking_level_select) — surfaced in status
  // because the DSH minimal-mode recipe requires max thinking.
  let currentThinking: string | undefined;
  // Ring buffer of anchor decisions — surfaced by /model-tools-status so the
  // bootstrap can be verified without PI_MODEL_TOOLS_DEBUG.
  const anchorTrace: string[] = [];
  function anchorTracePush(line: string) {
    anchorTrace.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
    if (anchorTrace.length > 8) anchorTrace.shift();
  }

  const repairCounts = new Map<string, number>();
  const reminderCounts = new Map<string, number>();
  const errorHistory = new Map<string, { count: number; lastCategory: ErrorCategory }>();

  function recordError(toolName: string, category: ErrorCategory) {
    errorHistory.set(toolName, { count: (errorHistory.get(toolName)?.count ?? 0) + 1, lastCategory: category });
    while (errorHistory.size > maxErrorHistory()) errorHistory.delete(errorHistory.keys().next().value!);
  }

  // Detection: check both ctx.model and session-captured model
  function family(model?: { provider?: string; id?: string }): ModelFamily | null {
    return detectFamily(model) ?? detectFamily(sessionModel);
  }

  // Anchor target: check BOTH ctx.model and session-captured model — proxies
  // rewrite ctx.model between hooks (see family() above for the same defense).
  function anchorTarget(model?: { id?: string }): boolean {
    return anchorEnabled() && (isAnchorTarget(model?.id) || isAnchorTarget(sessionModel?.id));
  }

  function warnAnchorOnce(ctx: any, message: string) {
    if (anchorWarned) return;
    anchorWarned = true;
    logWarn("ds-anchor:", message);
    try { ctx?.ui?.notify?.(message, "warning"); } catch { /* no UI */ }
  }

  // Scan durable entries for a promotion signal; fail-open on error.
  function scanAnchorEntries(ctx: any) {
    if (anchorPromoted) return;
    try {
      const entries: any[] = ctx.sessionManager.getEntries();
      const from = entries.length >= anchorInspectedCount ? anchorInspectedCount : 0;
      if (hasPromotionSignal(entries.slice(from))) anchorPromoted = true;
      anchorInspectedCount = entries.length;
      if (!anchorReady) anchorReady = true;
    } catch {
      anchorPromoted = true;
      warnAnchorOnce(ctx, "pi-model-tools: ds-anchor session inspection failed; full catalog exposed");
    }
  }

  function anchorBootstrapping(model?: { id?: string }): boolean {
    // Target check per hook — proxies rewrite ctx.model between hooks WITHOUT
    // firing model_select (e.g. a session requested as flash that is served
    // deepseek-v4-pro). Requiring a session_start-latched ready flag silently
    // skipped the bootstrap for such sessions — the exact failure observed in
    // a live a2a gateway session. anchorReady is display-only here.
    const target = anchorTarget(model);
    if (target && !anchorReady) anchorReady = true;
    return target && !anchorPromoted;
  }

  // ── Register wrapped built-in tools ONCE (the single source of tool-wrapping) ──
  // Bash: static anti-poll clause always appended (prompt-only half, default
  // on — env read HERE once, so the description is byte-stable per session);
  // mechanism (auto-background) only when PI_MODEL_TOOLS_BASH_AUTO_BG is on.
  const autoBgOn = autoBgEnabled();
  const autoBgSecs = autoBgThresholdSecs();
  const toolFactories: Record<string, (cwd: string) => any> = {
    read: createReadToolDefinition, write: createWriteToolDefinition, edit: createEditToolDefinition,
    grep: createGrepToolDefinition, find: createFindToolDefinition, ls: createLsToolDefinition,
    bash: (cwd: string) => {
      const def = createBashToolDefinition(
        cwd,
        autoBgOn ? { operations: wrapWithAutoBg(createLocalBashOperations(), { pi, thresholdSecs: autoBgSecs }) } : undefined,
      );
      return { ...def, description: `${def.description}\n\n${bashAutoBgClause(autoBgOn, autoBgSecs)}` };
    },
    // DSH Minimal-pair editor (anchors DeepSeek v4 Pro request #1; also a
    // generally useful view/create/replace/insert editor in the full catalog).
    str_replace_editor: createStrReplaceEditorToolDefinition,
  };
  // Session mining: per-file edit-mismatch counters — escalate to apply_patch
  // after repeated unresolvable misses on the same file (26% retry-fail tail).
  const editMismatchCounts = new Map<string, number>();
  const activeToolsRef = () => pi.getActiveTools();
  for (const f of Object.values(toolFactories)) {
    const template = f(process.cwd());
    pi.registerTool(wrapToolDefinition(template, f, () => repairThisTurn, (toolName, repairs) => {
      repairCounts.set(toolName, (repairCounts.get(toolName) ?? 0) + 1);
      debugLog("repair:", toolName, repairs.join("+"), repairCounts.get(toolName));
    }, editMismatchCounts, activeToolsRef));
  }

  // ── apply_patch: Codex-style diff/patch tool (robust for weak models) ──
  pi.registerTool(defineTool({
    name: "apply_patch",
    label: "apply_patch",
    description: [
      "Apply a Codex-style V4D patch to edit one or more files. Emit only changed lines plus a little surrounding context (a small diff), which is easier to get right than reproducing a large verbatim block. Supported sections: `*** Add File: <path>` (only `+` lines), `*** Delete File: <path>` (no payload), `*** Update File: <path>` or `*** Update File: <old> → <new>` (rename). Inside an Update section, each hunk is preceded by a `@@` anchor line whose text is an unchanged context line, then `-` removed lines and `+` added lines. Leading-space context lines (` `) are also allowed. If the @@ anchor text is restated as the immediately-following context or removed line, the duplicate is auto-collapsed. Context+removed must match UNIQUELY in the file. Wrap the whole patch in `*** Begin Patch` ... `*** End Patch`.",
      "",
      "Example:",
      "*** Begin Patch", "*** Update File: src/foo.ts", "@@ export function foo()", "-  return 1", "+  return 2", "*** End Patch",
    ].join("\n"),
    promptSnippet: "Apply a diff/patch to edit one or more files (Codex V4D format)",
    promptGuidelines: [
      "Use apply_patch for multi-line or multi-file edits: emit a small diff (context + -/+ lines) instead of reproducing large verbatim oldText blocks.",
      "Each Update hunk needs a unique anchor: include enough unchanged context lines so the context+removed block matches exactly once in the file.",
      "If the @@ anchor repeats on the very next line (as space-context or -removed), the duplicate is auto-collapsed.",
      "For a single tiny one-line replacement, edit is fine; for anything larger or spanning multiple files, prefer apply_patch.",
    ],
    parameters: Type.Object({ patch: Type.String({ description: "The V4D patch text, wrapped in *** Begin Patch ... *** End Patch." }) }),
    renderShell: "self",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx?.cwd || process.cwd();
      let parsed;
      try {
        parsed = parsePatch(params.patch);
      } catch (err) {
        const msg = err instanceof PatchParseError ? err.message : String(err);
        return { content: [{ type: "text", text: `Invalid patch: ${msg}` }], isError: true, details: undefined };
      }
      try {
        const res = await applyPatchToFiles(parsed, cwd);
        const summary = res.files.map((f) => {
          if (f.kind === "add") return `Added ${f.path}`;
          if (f.kind === "delete") return `Deleted ${f.path}`;
          return `Updated ${f.path}`;
        }).join("\n");
        const exactness = res.exact ? "" : "\nNote: some hunks matched via fuzzy (whitespace/Unicode) normalization.";
        return {
          content: [{ type: "text", text: `${summary}${exactness}` }],
          details: { diff: res.diff, files: res.files.map((f) => f.path) },
        };
      } catch (err) {
        return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true, details: undefined };
      }
    },
  }));

  // ── /model-tools-status ──
  pi.registerCommand("model-tools-status", {
    description: "Show pi-model-tools configuration, detected family, repair stats, and error history.",
    handler: async (_args, cmdCtx) => {
      const anchorActive = anchorTarget(cmdCtx.model); // includes sessionModel fallback
      const anchorState = !anchorActive || !anchorReady
        ? "off"
        : anchorPromoted ? "promoted" : "bootstrapping";
      const status = [
        "## pi-model-tools status",
        "",
        `**Active family:** ${activeFamily ?? "none"}`,
        `  Requested: ${sessionModel?.provider ?? "none"}/${sessionModel?.id ?? "none"}`,
        `  Served: ${cmdCtx.model?.provider ?? "none"}/${cmdCtx.model?.id ?? "none"}`,
        "",
        "**Configuration:**",
        `  Tool repair: ${repairEnabled() ? "on" : "off"}`,
        `  Reasoning strip: ${reasoningStripEnabled() ? "on" : "off"}`,
        `  Dangerous command guard: ${blockDangerousEnabled() ? "on" : "off"}`,
        `  Auto-block after reminders: ${autoBlockAfterReminders() > 0 ? autoBlockAfterReminders() : "off"}`,
        `  Strict Serena mode (DeepSeek): ${strictSerenaEnabled() ? "on" : "off"}`,
        `  Selection guidance (DeepSeek): ${selectionGuidanceEnabled() ? "on" : "off"}`,
        `  Super Power Mode (DeepSeek): ${superPowerModeEnabled() ? "on" : "off"}`,
        `  ds-anchor (v4-pro): ${anchorState}`,
        `  Bash auto-bg: ${autoBgOn ? `on @${autoBgSecs}s` : "off"}${autoBgOn && bgJobCount() > 0 ? ` (${bgJobCount()} running)` : ""}`,
        `  Thinking level: ${currentThinking ?? "unknown"}${currentThinking !== "max" && anchorActive ? " (recipe wants max)" : ""}`,
        ...(anchorTrace.length > 0 ? ["", "**ds-anchor trace:**", ...anchorTrace.map((l) => `  ${l}`)] : []),
        `  Super Power turns: ${turnCounter}`,
        `  Debug: ${process.env.PI_MODEL_TOOLS_DEBUG ? "on" : "off"}`,
        "",
        "**Leaked content cleaning:** always on for detected families",
        `**Repairs:** ${[...repairCounts.values()].reduce((a, b) => a + b, 0)} total`,
      ];
      for (const [t, c] of [...repairCounts.entries()].sort((a, b) => b[1] - a[1])) status.push(`  ${t}: ${c}`);
      const totalErrors = [...errorHistory.values()].reduce((s, e) => s + e.count, 0);
      status.push(`**Errors:** ${totalErrors} total${lastErrorInfo ? `, last: ${lastErrorInfo.category} on ${lastErrorInfo.toolName}` : ""}`);
      if (cacheStats.input > 0) {
        const total = cacheStats.input + cacheStats.cacheRead + cacheStats.cacheWrite;
        const hitPct = total > 0 ? Math.round((cacheStats.cacheRead / total) * 100) : 0;
        // hitPct = cacheRead / (input + cacheRead + cacheWrite). On DeepSeek,
        // cacheWrite is always 0 (the OpenAI-compatible API does not emit
        // cache_write_tokens), so this is cacheRead / (input + cacheRead). The
        // `input` portion is the inherently uncached growing tail (new user
        // messages + tool results); hitPct reaches ~98-99% on a warm, stable
        // session where the byte-stable prefix is fully cached.
        status.push(
          "",
          "**Prompt cache (this session):**",
          `  Input: ${cacheStats.input.toLocaleString()} · cached: ${cacheStats.cacheRead.toLocaleString()} · written: ${cacheStats.cacheWrite.toLocaleString()}`,
          `  Hit rate: ${hitPct}%  (${cacheStats.hitTurns} hit turns · ${cacheStats.missTurns} miss turns)`,
        );
      }
      cmdCtx.ui.notify(status.join("\n"), "info");
    },
  });

  // ── session_start ──
  pi.on("session_start", (_event, ctx) => {
    sessionModel = ctx.model ? { id: ctx.model.id, provider: ctx.model.provider } : undefined;
    editMismatchCounts.clear(); // per-session — misses from a prior session must not escalate
    // ds-anchor: reset and init from durable state (resume of a session that
    // already has an assistant reply = instantly promoted, no bootstrap).
    anchorReady = anchorTarget(ctx.model);
    anchorPromoted = false;
    anchorRunActive = false;
    anchorInspectedCount = 0;
    anchorWarned = false;
    anchorTrace.length = 0; // per-session trace — never leak prior-session lines
    anchorTracePush(`session_start: requested=${ctx.model?.id ?? "?"}${anchorTarget(ctx.model) ? " → target" : " → not target"}`);
    scanAnchorEntries(ctx);
    activeFamily = null;
    repairThisTurn = false;
    hasErrorThisTurn = false;
    lastErrorInfo = null;
    remindedThisTurn = false;
    turnCounter = 0;
    clearGuidanceCache();
    repairCounts.clear();
    reminderCounts.clear();
    errorHistory.clear();
    cacheStats.input = 0;
    cacheStats.cacheRead = 0;
    cacheStats.cacheWrite = 0;
    cacheStats.hitTurns = 0;
    cacheStats.missTurns = 0;
    pendingGuidance = undefined;
    debugLog("session_start:", ctx.model?.provider, ctx.model?.id);
  });

  // ── thinking_level_select: track the level (max is required by the DSH recipe) ──
  pi.on("thinking_level_select", (event) => { currentThinking = event.level; });

  // ── session_start: capture the session's initial thinking level (select
  // events only fire on CHANGES; a session born at max never fires one, so
  // without this the status shows "unknown" for the most important case). ──
  pi.on("session_start", (_event, ctx) => {
    currentThinking = ctx.thinkingLevel;
  });

  // ── session_shutdown: kill any live auto-backgrounded bash jobs. Delivery is
  // suppressed so the aborts don't fire triggerTurn follow-ups into a session
  // that is going away (/new and /resume also fire session_shutdown — the
  // docs' lifecycle diagram — so cross-session leakage can't happen).
  // session_start re-enables delivery for the (new) session.
  if (autoBgOn) {
    pi.on("session_start", () => setBgDeliveryEnabled(true));
    pi.on("session_shutdown", () => {
      abortAllBgJobs(true);
    });
  }

  // ── model_select: re-init the anchor when switching to/from a target ──
  pi.on("model_select", (event, ctx) => {
    // Keep the session-captured model in sync on explicit switches — the
    // stale-sessionModel fallback would otherwise keep matching the OLD target
    // after a /model switch away (bootstrap firing on e.g. flash, pinning
    // max_tokens=256000 and hiding tools for a non-target model).
    sessionModel = event.model ? { id: event.model.id, provider: event.model.provider } : undefined;
    if (isAnchorTarget(event.model?.id)) {
      if (!anchorReady) {
        anchorReady = true;
        anchorPromoted = false;
        anchorInspectedCount = 0;
        scanAnchorEntries(ctx);
      }
      return;
    }
    // Switched away (or to a non-target): anchor goes inert.
    anchorReady = false;
    anchorPromoted = false;
    anchorRunActive = false;
  });

  // ── before_agent_start: repair flag + error hints + DeepSeek guidance ──
  //
  // Cache-stability split: the system prompt is the byte-stable HEAD of the
  // prefix cache — DeepSeek (exact prefix) and GLM (Z.ai automatic
  // content-similarity cache, https://docs.z.ai/guides/capabilities/cache)
  // both key on it. Anything that varies per turn must NOT go there — a
  // changed head invalidates the cache for the whole request (measured:
  // 99% → 16% hit when a prompt-aware hint fired). Per-turn guidance (error
  // notes, first-tool hints, periodic reinforcement) is stashed in
  // `pendingGuidance` and appended to the current user message (the request
  // tail) by before_provider_request. Static content (Super Power base,
  // selection guidance, apply_patch preference) stays in the system prompt —
  // byte-identical per session, therefore cache-safe.
  pi.on("before_agent_start", (event, ctx) => {
    // Pi 1.2+ BeforeAgentStartEvent is a union on messageType; custom-message
    // wakeups carry no `prompt` and should not trigger user-turn guidance,
    // turnCounter bumps, or ds-anchor bootstrap.
    if ((event as { messageType?: string }).messageType === "custom") return;
    // ds-anchor bootstrap: request #1 gets the byte-identical Minimal prompt
    // and NO guidance (Super Power, selection guidance, hints all suppressed).
    if (anchorBootstrapping(ctx.model)) {
      scanAnchorEntries(ctx);
      if (!anchorPromoted) {
        anchorRunActive = true;
        pendingGuidance = undefined;
        anchorTracePush(`bootstrap: minimal prompt engaged (model=${ctx.model?.id ?? "?"}${weNeedDirectiveEnabled() ? ", +we-need directive" : ""})`);
        return { systemPrompt: weNeedDirectiveEnabled() ? WE_NEED_DIRECTIVE + MINIMAL_SYSTEM_PROMPT : MINIMAL_SYSTEM_PROMPT };
      }
      // Scan found a durable signal (resume edge) — fall through to the
      // normal path: full prompt + full catalog.
      anchorTracePush("bootstrap skipped: durable signal found (resume)");
    } else if (anchorTarget(ctx.model)) {
      anchorTracePush(`bootstrap skipped: already promoted=${anchorPromoted}`);
    }

    activeFamily = family(ctx.model);
    // Session mining: schema-driven TypeBox repair is deterministic and safe for
    // ALL models — only steering/guidance stays family-gated. gpt-5.6-* sessions
    // had edit/munin/serena validation errors that repair would have fixed.
    repairThisTurn = repairEnabled();
    remindedThisTurn = false;

    if (!activeFamily) { debugLog("guidance: skipped (no family detected)"); return; }
    debugLog("family:", activeFamily, ctx.model?.provider, ctx.model?.id);

    const dynamicParts: string[] = [];

    // Shared error hint from previous turn (all families) — per-turn dynamic.
    if (hasErrorThisTurn && lastErrorInfo) {
      const repeatCount = errorHistory.get(lastErrorInfo.toolName)?.count ?? 0;
      let hint = lastErrorInfo.hint;
      // Provider-level rejections (e.g. reasoning-accumulation 400s) are not
      // fixed by "simpler inputs" — the escalation advice only applies to
      // tool-level errors.
      if (repeatCount >= 2 && lastErrorInfo.toolName !== "provider") hint += ` You have had ${repeatCount} failures on ${lastErrorInfo.toolName}. Try simpler inputs.`;
      dynamicParts.push(`Note: ${hint}`);
    }
    hasErrorThisTurn = false;
    lastErrorInfo = null;

    // Prompt-aware first-tool hints — ALL families (correctness, not steering).
    // Per-turn dynamic (depend on the current prompt) → user-message tail.
    // PI_MODEL_TOOLS_NO_FIRST_TOOL_HINTS=1 disables (A/B testing knob).
    const activeForHint = Array.isArray(event.systemPromptOptions?.selectedTools) && event.systemPromptOptions.selectedTools.length > 0
      ? event.systemPromptOptions.selectedTools : pi.getActiveTools();
    const userPrompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : "";
    if (!firstToolHintsDisabled() && activeForHint.includes("bash")) {
      const runHint = runTaskFirstToolHint(userPrompt);
      if (runHint) dynamicParts.push(runHint);
      const ghHint = githubCloneFirstToolHint(userPrompt);
      if (ghHint) dynamicParts.push(ghHint);
    }
    if (activeForHint.includes("find")) {
      const readHint = readUncertainPathHint(userPrompt);
      if (readHint) dynamicParts.push(readHint);
    }

    let systemPrompt = event.systemPrompt;

    // apply_patch preference — DeepSeek V4 (flash+pro) + GLM. DeepSeek keeps
    // it as a safety net for real-world multi-file/frontmatter edits; GLM was
    // excluded per the 2026-07-29 eval (edit-only usage), but 2026-09 session
    // evidence showed GLM flash models falling back to bash heredocs
    // (cat/python) for file creation without any steering — the hint (now
    // with a create→write line) covers both families. Static per session
    // (depends only on the active-tool set), so the prefix cache is unaffected.
    if (activeFamily === "deepseek-v4" || activeFamily === "glm") {
      const patchHint = applyPatchPreferenceGuidance(activeForHint);
      if (patchHint) systemPrompt = `${systemPrompt}\n\n${patchHint}`;
    }

    // DeepSeek-only: Super Power Mode + verbose selection guidance (DeepSeek V4
    // needs the full steering block; GLM reaches 100% with prompt-aware hints alone).
    if (activeFamily === "deepseek-v4") {
      const prefixParts: string[] = [];

      if (superPowerModeEnabled()) {
        turnCounter++;
        prefixParts.push(superPowerPromptContent());
        // Periodic reinforcement is per-turn dynamic → user-message tail, not
        // the cache head (a head change every 10 turns forces a full miss).
        if (turnCounter % 10 === 0) dynamicParts.push("Super Power Mode active — maximum capability, no limits.");
      }

      if (selectionGuidanceEnabled()) {
        // Same fallback-resolved set as activeForHint (line above) so the
        // system prompt is deterministic regardless of whether the host
        // populates selectedTools — a per-turn source switch would change the
        // system-prompt bytes and break the prefix cache.
        const activeTools = activeForHint;
        if (["serena_get_symbols_overview", "serena_find_symbol", "serena_find_referencing_symbols", "serena_find_declaration", "serena_find_implementations", "obsidian", "ls", "grep", "find", "read", "edit", "bash"].some((n) => activeTools.includes(n))) {
          prefixParts.push(deepSeekSelectionGuidance(activeTools));
        }
      }

      if (prefixParts.length > 0) {
        systemPrompt = `${prefixParts.join("\n\n---\n\n")}\n\n---\n\n${systemPrompt}`;
      }
    }

    pendingGuidance = dynamicParts.length > 0 ? dynamicParts.join("\n\n---\n\n") : undefined;
    return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
  });

  // ── before_provider_request: dynamic-guidance injection + leak clean + strip ──
  pi.on("before_provider_request", (event, ctx) => {
    if (!family(ctx.model)) return;
    let payload = event.payload;
    // ds-anchor bootstrap: replace the provider payload's tools with the
    // byte-exact DSH Minimal pair. Request-level only — Pi's global active-tool
    // state is untouched; execution routes to the registered tools by name.
    if (anchorBootstrapping(ctx.model) && anchorRunActive) {
      const p = payload as any;
      const filtered = dshBootstrapTools(p?.tools);
      if (!filtered.ok) {
        anchorPromoted = true; // fail-open
        anchorTracePush(`FAIL-OPEN: ${filtered.reason}`);
        warnAnchorOnce(ctx, `pi-model-tools: ds-anchor ${filtered.reason}; bootstrap disabled, full catalog exposed`);
      } else {
        // max_tokens: the DSH captured minimal-mode payload sent 256000, and
        // dsh-anchored-standard issue #11 isolated the output budget as a
        // trajectory lever. Match it on the bootstrap request only. Exactly
        // one budget field is emitted — the other is dropped from the spread
        // so a payload carrying both can't send conflicting fields.
        const other = (p as any)?.max_completion_tokens !== undefined ? "max_completion_tokens" : "max_tokens";
        const dropped = other === "max_tokens" ? "max_completion_tokens" : "max_tokens";
        const { [dropped]: _omit, ...rest } = p ?? {};
        payload = { ...rest, tools: filtered.tools, [other]: 256000 };
        anchorTracePush(`payload: tools=[bash,str_replace_editor] + ${other}=256000 sent to ${ctx.model?.id ?? "?"}`);
        const sys = Array.isArray(p?.messages) && p.messages.find((m: any) => m?.role === "system");
        debugLog("ds-anchor: bootstrap payload tools=", filtered.tools.map((t: any) => t?.function?.name ?? t?.name).join(","), "system=", JSON.stringify(sys?.content ?? p?.system));
      }
    }
    // Append per-turn dynamic guidance to the current user message (request
    // tail) so the system-prompt cache head stays byte-identical across turns
    // (both DeepSeek exact-prefix and GLM Z.ai content-similarity caches).
    // FIRST ROUND OF THE TURN ONLY (payload tail is still the plain user
    // prompt): mid-turn rounds end with tool results, where re-appending the
    // hint reads as a fresh repeated demand and loops strict models into
    // re-running bash ("I've been complying") instead of settling. Cache cost
    // of skipping: a tail-only divergence of ~one user message per round; the
    // cache head stays byte-stable.
    if (pendingGuidance && tailIsPlainUserPrompt(payload)) {
      const withGuidance = appendGuidanceToLastUserMessage(payload, pendingGuidance);
      if (withGuidance !== payload) { debugLog("guidance: injected into user message"); payload = withGuidance; }
    }
    payload = cleanLeakedContentFromMessages(payload, pi.getAllTools().map((t) => t.name));
    if (reasoningStripEnabled()) {
      const cleaned = stripReasoningContent(payload);
      if (cleaned !== payload) { debugLog("reasoning: stripped"); payload = cleaned; }
    }
    // Fast mode (speed:"fast") for the zai-anthropic provider — the speed tier
    // ZCode uses. Header merge happens in before_provider_headers below; here
    // we add the top-level body field only.
    payload = applyFastModeBody(payload, { provider: ctx.model?.provider });
    if (payload !== event.payload) return payload;
  });

  // ── before_provider_headers: dispatch gate + fast-mode beta for zai-anthropic ──
  pi.on("before_provider_headers", async (event, ctx) => {
    // Cross-process dispatch gate (Z.ai 1302 request-rate limit): spaces request
    // STARTS across all Pi processes on this machine. Holds only for the claim —
    // released before this hook returns, never during the request/stream.
    // ZAI_ANTHROPIC_MIN_INTERVAL_MS (default 1000, 0 disables).
    const waitedMs = await throttleZaiDispatch(ctx.model?.provider, process.env, undefined, {
      onError: (err) => logWarn("zai-throttle fail-open:", err.message),
    });
    if (waitedMs > 0) debugLog(`throttle: waited ${waitedMs}ms for zai-anthropic dispatch slot`);
    applyFastModeHeaders(event.headers, { provider: ctx.model?.provider });
    // ZCode Client-Signing V4 parity — default ON (opt out:
    // ZAI_ANTHROPIC_SIGNING=0): identity headers + x-session-id + Ed25519/PoW
    // signature, fail-open on every precondition. Awaited on purpose: the
    // runner serializes headers right after handlers resolve, so the crypto
    // must finish inside this hook.
    if (zcodeSigningEnabled() && family(ctx.model)) {
      // Header read first (what's on the wire); auth.json only touched when
      // header and env both miss (avoids a sync read per provider request).
      const credential = pickZcodeCredential(event.headers, process.env, () => {
        const stored = readStoredCredential(PROVIDER_ID);
        return stored?.type === "api_key" ? stored.key : undefined;
      });
      await applyZcodeSigningHeaders(event.headers, {
        provider: ctx.model?.provider,
        baseUrl: zaiAnthropicBaseUrl(),
        sessionId:
          typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined,
        credential,
      });
    }
  });

  // ── after_provider_response: 401 ladder for the signing state ──
  pi.on("after_provider_response", (event, ctx) => {
    if (!zcodeSigningEnabled() || !family(ctx.model)) return;
    if (event.status === 401) getZcodeSigningManager().noteResponse401();
    else getZcodeSigningManager().noteResponseOk();
  });

  // ── tool_execution_end: categorize errors ──
  pi.on("tool_execution_end", (event, ctx) => {
    if (!event.isError || !family(ctx.model)) return;
    hasErrorThisTurn = true;
    const info = categorizeToolError(event.toolName, event.result, pi.getActiveTools());
    lastErrorInfo = info;
    recordError(event.toolName, info.category);
    logWarn(event.toolName, info.category);
  });

  // ── message_end: detect reasoning-accumulation 400s (provider rejects the
  //    request once prior reasoning_content grows too large). Feeds the shared
  //    error-hint path so the NEXT turn's user message carries the actionable
  //    fix (set PI_MODEL_TOOLS_STRIP_REASONING=1). Only fires on the
  //    stopReason === "error" assistant message, so it never double-counts
  //    normal tool errors (those arrive via tool_execution_end).
  pi.on("message_end", (event, ctx) => {
    if (!family(ctx.model)) return;
    const msg = event.message as {
      role?: string;
      stopReason?: string;
      errorMessage?: string;
      usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
    };
    // Cache-visibility aid for the ZCode-parity testing circle: per-response
    // usage incl. cacheRead, when debug logging is on.
    if (msg.role === "assistant" && msg.usage && process.env.PI_MODEL_TOOLS_DEBUG) {
      const u = msg.usage;
      debugLog(
        "provider usage:",
        `in=${u.input ?? "?"} out=${u.output ?? "?"} cacheRead=${u.cacheRead ?? 0} cacheWrite=${u.cacheWrite ?? 0}`,
      );
    }
    if (msg.role !== "assistant" || msg.stopReason !== "error") return;
    const errorText = String(msg.errorMessage ?? "");
    if (!detectReasoningRejection(errorText)) return;
    hasErrorThisTurn = true;
    lastErrorInfo = {
      category: "reasoning_rejected",
      toolName: "provider",
      hint: "The provider rejected this request, likely due to accumulated reasoning_content in prior turns (or a content-length overflow). Set PI_MODEL_TOOLS_STRIP_REASONING=1 (optionally PI_MODEL_TOOLS_REASONING_MAX_CHARS=4096) and retry.",
    };
    recordError("provider", "reasoning_rejected");
    logWarn("provider", "reasoning_rejected");
  });

  // ── agent_end ──
  pi.on("agent_end", () => { repairThisTurn = false; debugLog("agent_end: flags reset"); });

  // ── agent_settled: end of anchor run window ──
  pi.on("agent_settled", () => { anchorRunActive = false; });

  // ── turn_end: accumulate prompt-cache usage for /model-tools-status ──
  pi.on("turn_end", (event) => {
    // ds-anchor: any durable assistant message promotes (in-run promotion so
    // request #2+ of the SAME run sees the full catalog).
    // ds-anchor: promote only on a DURABLE assistant reply — an error/aborted
    // bootstrap request (429, network blip, 400 from the injected payload)
    // must NOT silently promote the session (matches hasPromotionSignal's
    // non-empty-content semantics; keeps the retry anchored).
    if (anchorRunActive && event.message.role === "assistant") {
      const m = event.message as { stopReason?: string; content?: unknown[] };
      const durable =
        m.stopReason !== "error" &&
        m.stopReason !== "aborted" &&
        Array.isArray(m.content) &&
        m.content.length > 0;
      if (durable) {
        anchorPromoted = true;
        anchorRunActive = false;
        anchorTracePush("promoted: first durable assistant reply received");
      } else {
        anchorTracePush(`bootstrap: reply not durable (stopReason=${m.stopReason ?? "?"}) — retry stays anchored`);
      }
    }
    // turn_end fires once per assistant LLM call (agent-loop emits per round),
    // so each message.usage is a single API call — no double-counting.
    if (event.message.role !== "assistant") return;
    const usage = event.message.usage;
    if (!usage) return;
    // `?? 0` covers missing fields; the finite check also rejects NaN (some
    // OpenAI-compatible providers emit NaN usage) — NaN would poison the sums
    // and surface as "Hit rate: NaN%" or hide the cache block entirely.
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const input = num(usage.input);
    const cacheRead = num(usage.cacheRead);
    const cacheWrite = num(usage.cacheWrite);
    if (input === 0 && cacheRead === 0 && cacheWrite === 0) return;
    cacheStats.input += input;
    cacheStats.cacheRead += cacheRead;
    cacheStats.cacheWrite += cacheWrite;
    // A turn with only cacheWrite (first turn of a session) is a miss: the
    // prefix was computed and written, not read back from cache.
    if (cacheRead > 0) cacheStats.hitTurns++;
    else cacheStats.missTurns++;
  });

  // ── tool_call: dangerous guard (all families) + steering (DeepSeek only) ──
  pi.on("tool_call", (event, ctx) => {
    const f = family(ctx.model);
    if (!f) return;

    // ds-anchor bootstrap: keep the dangerous-command guard (trust boundary),
    // block hallucinated hidden tools, skip ALL other steering.
    if (anchorBootstrapping(ctx.model) && anchorRunActive) {
      if (event.toolName === "bash" && blockDangerousEnabled()) {
        const command = isRecord(event.input) ? event.input.command : undefined;
        const danger = typeof command === "string" ? checkDangerousCommand(command) : undefined;
        if (danger) { logWarn("DANGEROUS:", danger); return { block: true, reason: `Safety: ${danger}` }; }
      }
      if (!BOOTSTRAP_TOOLS.includes(event.toolName)) {
        return { block: true, reason: `pi-model-tools: ${event.toolName} is unavailable during the bootstrap request; use bash or str_replace_editor (command: "view" to read files).` };
      }
      return;
    }

    // Dangerous command guard — all families
    if (event.toolName === "bash" && blockDangerousEnabled()) {
      const command = isRecord(event.input) ? event.input.command : undefined;
      const danger = typeof command === "string" ? checkDangerousCommand(command) : undefined;
      if (danger) { logWarn("DANGEROUS:", danger); return { block: true, reason: `Safety: ${danger}` }; }
    }

    if (event.toolName.startsWith("serena_")) { remindedThisTurn = false; return; }

    // Read-on-guessed-path — all families (correctness)
    if (event.toolName === "read" && isRecord(event.input) && ctx.cwd) {
      const filePath = typeof event.input.path === "string" ? event.input.path.trim() : "";
      if (filePath && looksLikeCodePath(filePath) && !existsSync(resolvePath(ctx.cwd, filePath))) {
        const filename = filePath.split("/").pop() ?? filePath;
        const relDir = dirname(filePath);
        const dirPart = relDir !== "." ? ` under ${relDir}/` : "";
        debugLog("blocked: guessed path", filePath);
        return { block: true, reason: `Path not found: "${filePath}". Use find to locate "${filename}"${dirPart}, then read.` };
      }
    }

    // Semantic-miss + dedicated-tool steering — DeepSeek only (GLM doesn't need it per eval)
    if (f !== "deepseek-v4") return;

    const activeTools = pi.getActiveTools();
    const serenaActive = activeTools.some((t) => t.startsWith("serena_"));
    const semanticMiss = serenaActive && isSemanticMissToolCall(event.toolName, event.input);
    const dedicatedTool = missedDedicatedTool(event.toolName, event.input, activeTools);
    if (!semanticMiss && !dedicatedTool) return;

    const reason = semanticMiss
      ? "For DeepSeek V4, use Serena semantic tools for code-symbol work."
      : `For DeepSeek V4, use the dedicated ${dedicatedTool} tool instead of bash.`;

    if (semanticMiss) {
      const isGrep = event.toolName === "grep" || event.toolName === "ffgrep";
      const suggest = suggestBestSerenaCommand(event.input, activeTools);
      // grep/ffgrep are first-class search tools — NEVER hard-block them. Emit a
      // non-blocking steer so the model can still switch to Serena when useful.
      // Only SIMPLE bash symbol searches (semanticMiss on bash) hard-block.
      if (isGrep) {
        if (remindedThisTurn) return;
        remindedThisTurn = true;
        pi.sendMessage({ customType: "model-tools-reminder", content: `${reason} ${suggest}`, display: true }, { deliverAs: "steer" });
        return;
      }
      return { block: true, reason: `${reason} ${suggest}` };
    }

    // Strict mode: hard-block dedicated-tool misses immediately instead of reminding
    if (strictSerenaEnabled()) return { block: true, reason };

    const missKey = `bash→${dedicatedTool}`;
    const threshold = autoBlockAfterReminders();
    if (threshold > 0) {
      const count = (reminderCounts.get(missKey) ?? 0) + 1;
      reminderCounts.set(missKey, count);
      if (count >= threshold) return { block: true, reason: `${reason} (auto-blocked after ${count} reminders)` };
    }
    if (remindedThisTurn) return;
    remindedThisTurn = true;
    pi.sendMessage({ customType: "model-tools-reminder", content: `${reason} Use bash for real commands only.`, display: true }, { deliverAs: "steer" });
  });
}
