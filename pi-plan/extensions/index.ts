import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import {
  CustomEditor,
  getAgentDir,
  isToolCallEventType,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { PLAN_MODE_SERENA_GUIDANCE } from "./lib/guidance";
import { isOverloadError } from "./lib/fallback";
import { detectWorkspaceConflict, describeConflict, removeLease, writeLease, type WorkspaceConflict } from "./lib/workspace-guard";
import { captureRewindCheckpoint, restoreRewindCheckpoint, rewindToFlowBaseline, snapshotUntrackedFiles, validateRewindCheckpoint, type RewindCheckpoint } from "./lib/lifecycle";
import { BLOCKED_TOOLS, READ_ONLY_TOOLS } from "./lib/plan-tools";
import { loadUtilityConfig, parseModel } from "./lib/utility-config";
import { advanceGoal, DEFAULT_GOAL_MAX_TURNS, registerGoal, type GoalAccessors, type GoalState } from "./commands/goal";
import { chooseModel, exactModel, modelRef, modelSearchText, type Model } from "./lib/model-picker";
import { fuzzyFilter } from "@earendil-works/pi-tui";
// Static import (repo-standard pattern): pi-classifier is side-effect-free at
// module scope, so this dependency copy does NOT activate it as an extension —
// it only brings the plan-gate helper. The ambient types live in lib/classifier-shim.d.ts.
import { planGateVerdict } from "@bacnh85/pi-classifier";
import { registerBtw } from "./commands/btw";
import { registerDoctor } from "./commands/doctor";
import { registerHandoff } from "./commands/handoff";
import { registerSpecs } from "./commands/specs";

const STATUS_KEY = "pi-plan";
/** Most-recent user prompt (string content only) — feeds the plan gate's
 *  `serves_plan` question so Jev can judge whether the command serves the ask. */
let lastUserAsk = "";
const DEFAULT_PLAN_DIR = ".agents/plans";
const PLAN_TOOL = "write_plan";
const ASK_USER_QUESTION_TOOL = "ask_user_question";
const PLAN_EXECUTE_COMMAND = "plan-execute";
// ponytail: keep in sync with pi-review/extensions/index.ts REVIEW_EVENT
const REVIEW_EVENT = "pi-review:run";
const MAX_REVIEW_PASSES = 3;
/** pi-subagent's public one-request/one-response service event (keep in sync
 *  with pi-subagent/extensions/service.ts SUBAGENT_REQUEST_EVENT). Used by
 *  worktree isolation to run implement/fix in an isolated child. */
const SUBAGENT_REQUEST_EVENT = "pi-subagent:run";
const REVIEW_INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
const REVIEW_HARD_TIMEOUT_MS = 20 * 60 * 1000;
const ISOLATED_HARD_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_DIRTY_PATCH_BYTES = 50 * 1024;
const MAX_UNTRACKED_REVIEW_BYTES = 12 * 1024;
/** Canonical config location: the `pi-plan` key in Pi's global settings.json
 *  (getAgentDir()). Non-secret extension config belongs there — not in a
 *  private file — per the repo config-placement rule. */
function settingsFile(): string {
  return path.join(getAgentDir(), "settings.json");
}
/** Legacy pre-0.13.0 preferences file — migrated into settings.json on load. */
function legacyPreferencesFile(): string {
  return path.join(getAgentDir(), "pi-plan", "preferences.json");
}
const REWIND_CHECKPOINT_TYPE = "pi-plan-rewind";
const MAX_REWIND_CHECKPOINTS = 100;
const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number];
type PlanStatus = "draft" | "approved" | "executing";
type FlowPhase = "implement" | "fix" | "review" | "done" | "stopped";

interface ReviewFinding {
  severity: string;
  file: string;
  line: number;
  issue: string;
  evidence: string;
  expectedBehavior: string;
  suggestedFix: string;
  acceptanceCriteria: string;
  blocking: boolean;
}

interface FlowState {
  baseline: string;
  initialDirty: string;
  initialCachedPatch?: string;
  initialUnstagedPatch?: string;
  initialUntrackedSnapshot?: string;
  initialUntrackedSnapshotVersion?: 1;
  phase: FlowPhase;
  reviewPass: number;
  /** Worktree isolation: implement/fix run in a pi-subagent worktree child
   *  instead of the host session. Recorded at flow start. */
  execution?: "host" | "worktree";
  verificationSummary?: string;
  reviewFindings?: ReviewFinding[];
  blockingFindings?: ReviewFinding[];
}

interface PlanState {
  enabled: boolean;
  toolsBeforePlan?: string[];
  lastPlanPath?: string;
  lastPlanTitle?: string;
  lastPlanStatus?: PlanStatus;
  planReadyForReview?: boolean;
  specGateActive?: boolean;
  specGatePlanMode?: boolean;
  specPath?: string;
  flow?: FlowState;
  goal?: GoalState;
  /** Model + thinking active before entering plan mode — restored on leave. */
  prePlanModel?: string;
  prePlanThinking?: ThinkingLevel;
}

interface PlanPreferences {
  version: 3;
  /** Model used only while plan mode is active (unset = leave Pi's model alone). */
  planModel?: string;
  /** Thinking level applied on entering plan mode (unset = leave it alone). */
  planThinking?: ThinkingLevel;
  goalModel?: string;
  /** Ordered fallback model refs (provider/id) tried on overload/rate-limit. */
  fallbackModels?: string[];
  /** Autonomous flow: approve a written plan and run plan→implement→verify→
   *  review→fix without a human keypress (default false). */
  autoFlow?: boolean;
  /** Workspace collision policy for autonomous runs: "block" (default),
   *  "warn", or "off". */
  workspaceGuard?: WorkspaceGuardPolicy;
  /** Route implement/fix through a pi-subagent worktree child (default off). */
  flowIsolation?: "worktree" | "off";
}

type WorkspaceGuardPolicy = "block" | "warn" | "off";

interface WritePlanParams {
  title?: string;
  content: string;
  status?: PlanStatus;
}

interface PlanQuestionOption {
  label: string;
  description?: string;
}

interface PlanQuestionParams {
  question: string;
  options: PlanQuestionOption[];
  recommended?: string;
  allowOther?: boolean;
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

function isWorkspaceGuardPolicy(value: unknown): value is WorkspaceGuardPolicy {
  return value === "block" || value === "warn" || value === "off";
}

function isPlanStatus(value: string | undefined): value is PlanStatus {
  return value === "draft" || value === "approved" || value === "executing";
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "plan";
}

function normalizePlanContent(params: WritePlanParams): string {
  const title = params.title?.trim() || "Plan";
  const body = params.content.trim();
  if (/^#\s+/m.test(body)) return `${body}\n`;
  return `# ${title}\n\n${body}\n`;
}

/** First '# Heading' in the content — lets write_plan tolerate a missing title arg. */
function deriveTitle(content: string): string | undefined {
  return content.match(/^#\s+(.+)$/m)?.[1]?.trim() || undefined;
}

function planPath(cwd: string, title: string, dir: string = DEFAULT_PLAN_DIR): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(cwd, expandPlansDir(dir), `${stamp}-${slugify(title)}.md`);
}

/** Expand the {yyyymm} placeholder at write time (e.g. ".agents/plans/{yyyymm}"). */
function expandPlansDir(dir: string, d: Date = new Date()): string {
  return dir.replace("{yyyymm}", d.toISOString().slice(0, 7).replace("-", ""));
}

/** True when `resolved` is a file inside the plans dir; `{yyyymm}` matches any
 *  single path segment (any position, `/` or `\` separators), so draft
 *  refinements across months stay safe regardless of where the placeholder
 *  sits. Segments are compared after resolving against `cwd`, so `..` and
 *  sibling escapes are rejected. */
export function isInsidePlansDir(resolved: string, plansDir: string, cwd: string): boolean {
  const pattern = path.resolve(cwd, plansDir).split(/[\\/]/).filter(Boolean);
  const actual = path.resolve(cwd, resolved).split(/[\\/]/).filter(Boolean);
  const wildcard = pattern.indexOf("{yyyymm}");
  const root = wildcard === -1 ? pattern : pattern.filter((seg) => seg !== "{yyyymm}");
  // An inside path is strictly deeper than the root.
  if (actual.length <= root.length) return false;
  if (wildcard !== -1) actual.splice(wildcard, 1);
  return root.every((seg, i) => actual[i] === seg);
}

function relativeToCwd(cwd: string, absolutePath: string): string {
  return path.relative(cwd, absolutePath).split(path.sep).join("/");
}

/**
 * Shared approval gate for plan mode. The old yes/no `ctx.ui.confirm` asked
 * the same question on every call; this select offers the standard dispositions
 * and short-circuits the rest of the session for "this session" answers.
 * Returns undefined (allow) or a block reason string.
 */
async function planApprovalPrompt(
  ctx: { hasUI?: boolean; ui?: { select: (t: string, o: string[], opts?: { blockedKind?: "permission" | "question" }) => Promise<string | undefined> } },
  title: string,
  detail: string,
  remember: (key: string) => void,
  rememberKey: string,
): Promise<string | undefined> {
  const choice = await ctx.ui!.select(
    `${title}\n\n${detail}`,
    ["Allow once", "Allow for this session", "Deny"],
    { blockedKind: "permission" },
  );
  if (choice === "Allow for this session") {
    remember(rememberKey);
    return undefined;
  }
  if (choice === undefined || choice === "Deny") return `${title.replace(/ in plan mode\?$/, "")} rejected by user.`;
  return undefined; // Allow once
}

export { snapshotUntrackedFiles } from "./lib/lifecycle";

function formatShortContextUsage(ctx: ExtensionContext): string {
  const usage = ctx.getContextUsage();
  return usage?.percent === null || usage?.percent === undefined
    ? "Context unknown."
    : `Context: ${Math.round(usage.percent)}% used.`;
}

function buildExecutionPrompt(relativePlan: string, mode: "current" | "new", flow = false): string {
  const prefix = mode === "new" ? "This is a fresh session created from an approved pi-plan. " : "";
  const verification = flow ? " Finish your response with `[verification: pass]` after listing exact checks and outcomes, or `[verification: fail]` with the blocker." : "";
  return `${prefix}Execute the approved plan in ${relativePlan}. Read the plan file if needed, keep the implementation scoped to the plan, update the plan if reality differs materially, and run the verification described there.${verification}`;
}

function hasOpenQuestionWarning(content: string): boolean {
  const headingRe = /(^|\n)#{1,6}\s+.*open questions?.*\n/gi;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(content)) !== null) {
    const rest = content.slice(match.index + match[0].length);
    // ponytail: scope to same section — stop at the next heading of any level
    const nextHeading = rest.match(/\n(?=#{1,6}\s)/);
    const section = nextHeading ? rest.slice(0, nextHeading.index!) : rest;
    if (/\?/.test(section)) return true;
  }
  return false;
}

type CommandDisposition = "read" | "write" | "confirm";

/** Classify one shell command for plan mode without attempting to interpret arbitrary executables. */
/** Split a shell command on separators (; & | and raw line breaks) that are OUTSIDE quotes. */
function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (/[;&|\r\n]/.test(ch)) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

// Read-only git subcommands auto-allowed in plan mode. Anything not matched here
// falls through to "write" (hard-blocked) in classifySegment — the conservative
// default. Ambiguous forms (e.g. `git config` without --get/--list) are NOT here.
// All forms tolerate global opts: -C with quoted paths (`-C "my repo"`), -c k=v
// (quoted values), and --no-pager — from session analysis: `git -C repo status`
// was hard-blocked (35 sessions). The quoting alternatives only match quoted
// tokens, so they cannot swallow a mutating subcommand.
// ponytail: one allowlist, conservative fallthrough; when unsure, omit → block.
const GIT_PREFIX = "^git\\s+(?:-C\\s+(?:\"[^\"]*\"|'[^']*'|\\S+)\\s+|-c\\s+\\S+=(?:\"[^\"]*\"|\\S+)\\s+|--no-pager\\s+)*";
const GIT_READ_ONLY = new RegExp(`${GIT_PREFIX}(?:status|rev-parse|diff|show|log|ls-files|ls-tree|ls-remote|cat-file|rev-list|shortlog|describe|for-each-ref|show-ref|symbolic-ref|name-rev|blame|annotate)\\b`, "i");
const GIT_BRANCH_READ_ONLY = new RegExp(`${GIT_PREFIX}branch\\s+(?:-[va]+|--(?:list|all|remote|merged|no-merged|contains|show-current))\\b`, "i");
const GIT_TAG_READ_ONLY = new RegExp(`${GIT_PREFIX}tag\\s+(?:--list\\b|-\\w*l\\b)`, "i");
const GIT_REMOTE_READ_ONLY = new RegExp(`${GIT_PREFIX}remote(?:\\s+(?:-[va]+|show\\b|get-url\\b)[^\\n]*)?$`, "i");
const GIT_CONFIG_READ_ONLY = new RegExp(`${GIT_PREFIX}config\\s+(?:--(?:get|get-regexp|get-all|list)|-l)\\b`, "i");
const GIT_REFLOG_READ_ONLY = new RegExp(`${GIT_PREFIX}reflog(?:\\s+show\\b.*)?$`, "i");
const GIT_EXTERNAL_DRIVER = /(?:\s--(?!no-)(?:ext-diff|textconv)\b)|(?:\s-c\s+["']?diff\.)/i;

// Patch-rendering subcommands run configured diff drivers (textconv is
// default-on for diff/show/log -p/blame when a repo .gitattributes names a
// driver the user's gitconfig defines). GIT_EXTERNAL_DRIVER catches only the
// flag-invited forms; when a driver is actually configured in this repo, these
// subcommands drop to the confirm tier unless the run explicitly disables the
// drivers. Probed once per session (session_start); empty in most repos →
// zero behavior change. // ponytail: confirm tier, not per-driver parsing.
const GIT_PATCH_SUBCOMMANDS = /^(?:git\s+(?:-C\s+\S+\s+|-c\s+\S+=\S+\s+|--no-pager\s+)*)(?:diff|show|log|blame|annotate)\b/i;
const GIT_DRIVERS_DISABLED = /--(?:no-ext-diff|no-textconv)\b/i;
let repoHasDiffDriver = false;

async function probeDiffDrivers(cwd: string): Promise<void> {
  repoHasDiffDriver = false;
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile("git", ["config", "--get-regexp", "\\.(textconv|driver)$"], { cwd }, (err, out) => (err ? reject(err) : resolve(String(out))));
    });
    repoHasDiffDriver = stdout.trim().length > 0;
  } catch { /* no driver configured (exit 1) or git unavailable */ }
}

function isGitReadOnly(inspection: string): boolean {
  // External diff/textconv drivers execute arbitrary commands (from user
  // gitconfig or injected via `-c diff.*=`); never auto-allow them as read.
  // `--no-ext-diff`/`--no-textconv` (disabling drivers) remain safe.
  if (GIT_EXTERNAL_DRIVER.test(inspection)) return false;
  return GIT_READ_ONLY.test(inspection)
    || GIT_BRANCH_READ_ONLY.test(inspection)
    || GIT_TAG_READ_ONLY.test(inspection)
    || GIT_REMOTE_READ_ONLY.test(inspection)
    || GIT_CONFIG_READ_ONLY.test(inspection)
    || GIT_REFLOG_READ_ONLY.test(inspection);
}

/** Diff-driver-aware git classification: read → confirm when patch-rendering
 *  commands could execute a configured driver (and the env-prefix form, which
 *  can arm GIT_EXTERNAL_DIFF, is never a plain read). */
function classifyGitSegment(inspection: string, gitEnvArmed: boolean): CommandDisposition {
  // GIT_* env assignments on a git command can arm GIT_EXTERNAL_DIFF, which
  // executes with NO flag. Other env prefixes (FOO=1, LANG=C) stay read —
  // blanket-confirming them would re-create the env-prefix prompt flood the
  // ENV_ASSIGNMENT stripping was built to fix. (PAGER/CORE_PAGER need a tty;
  // agent bash has none. GIT_ASKPASS/GIT_SSH_COMMAND fire only on network
  // subcommands, already write-classified.)
  if (gitEnvArmed) return "confirm";
  if (!GIT_DRIVERS_DISABLED.test(inspection) && repoHasDiffDriver && GIT_PATCH_SUBCOMMANDS.test(inspection)) {
    return "confirm";
  }
  return isGitReadOnly(inspection) ? "read" : "write";
}

// Resolve whether a named subagent is read-only (safe to auto-allow in plan mode).
// A subagent is read-only when its frontmatter declares `sandbox: read-only` OR
// its `tools:` is a subset of READ_ONLY_TOOLS (covers versions predating the
// `sandbox:` field). Bundled agents resolve from @bacnh85/pi-subagent (production)
// or a monorepo sibling dir (dev); user agents from getAgentDir(). Failures fail
// closed (confirm). ponytail: single resolver, cached per name.
const subagentReadOnlyCache = new Map<string, boolean>();

async function isSubagentReadOnly(name: string): Promise<boolean> {
  const cached = subagentReadOnlyCache.get(name);
  if (cached !== undefined) return cached;
  const result = await resolveSubagentReadOnly(name).catch(() => false);
  subagentReadOnlyCache.set(name, result);
  return result;
}

async function resolveSubagentReadOnly(name: string): Promise<boolean> {
  const candidates: string[] = [];
  try {
    const require = createRequire(import.meta.url);
    const bundledDir = path.dirname(require.resolve("@bacnh85/pi-subagent/agents/scout.md"));
    candidates.push(path.join(bundledDir, `${name}.md`));
  } catch { /* pi-subagent not resolvable → try monorepo sibling */ }
  candidates.push(path.resolve(import.meta.dirname, "../../pi-subagent/agents", `${name}.md`));
  candidates.push(path.join(getAgentDir(), "agents", `${name}.md`));
  for (const candidate of candidates) {
    let text: string;
    try { text = await readFile(candidate, "utf8"); } catch { continue; }
    if (!text.startsWith("---")) continue;
    const end = text.indexOf("\n---", 3);
    if (end < 0) continue;
    const fm = text.slice(3, end);
    if (/^sandbox:\s*read-only\b/im.test(fm)) return true;
    const toolsMatch = fm.match(/^tools:\s*(.+)$/m);
    if (toolsMatch) {
      const tools = toolsMatch[1].split(",").map((t) => t.trim()).filter(Boolean);
      if (tools.length > 0 && tools.every((t) => READ_ONLY_TOOLS.has(t))) return true;
    }
  }
  return false;
}

function extractSubagentNames(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const obj = input as Record<string, unknown>;
  const names: string[] = [];
  if (typeof obj.agent === "string") names.push(obj.agent);
  if (Array.isArray(obj.tasks)) for (const t of obj.tasks) if (t && typeof t === "object" && typeof (t as { agent?: unknown }).agent === "string") names.push((t as { agent: string }).agent);
  if (Array.isArray(obj.chain)) for (const c of obj.chain) if (c && typeof c === "object" && typeof (c as { agent?: unknown }).agent === "string") names.push((c as { agent: string }).agent);
  return [...new Set(names)];
}

function classifyCommand(cmd: string): CommandDisposition {
  const c = cmd.trim();
  if (!c) return "confirm";
  // Redirections (stdout/stderr to files, here-docs) can create/modify files.
  // Discarding forms are read-safe: n>/dev/null and append n>>/dev/null (exact
  // null-device target, anchored so >/dev/null2 keeps its `>` → stays write)
  // and fd dups/close (2>&1, 2>&-). Top false-block from session analysis:
  // `find … 2>/dev/null | head`. Command substitution and heredocs are always
  // writes; bare `<`/`>` still block (heredoc `<<`, redirects). A raw line break
  // is only a command separator — segment splitting below classifies each line,
  // so quoted multi-line jq/awk programs no longer false-block (session analysis:
  // multi-line commands were the top remaining false "write").
  // ponytail: < input redirect stays conservative (blocked) — rare in practice.
  const cNoDiscard = c.replace(/\d*>+\s*\/dev\/null(?![\w.\/-])|\d*>&[\d-]/g, "");
  if (/[<>]/.test(cNoDiscard) || /\$\(|`/.test(c) || /--output(?:=|\s)/i.test(c)) return "write";
  // Split on command separators OUTSIDE quotes so read-only pipelines (grep ... | head)
  // and chains (ls -la; echo done) classify per segment, while quoted alternation
  // patterns like "sqi_manager_task\|SYS_Tasks" stay one segment. The whole command
  // is read only if EVERY segment is read only; any known writer wins; else confirm.
  // Split the stripped string so `2>&1` isn't cut at its bare `&`.
  const segments = splitShellSegments(cNoDiscard);
  if (segments.length > 1) {
    if (segments.some((seg) => classifySegment(seg) === "write")) return "write";
    if (segments.every((seg) => classifySegment(seg) === "read")) return "read";
    return "confirm";
  }
  return classifySegment(c);
}

// Env-assignment prefixes (`S=<file>; jq …`, `FOO=a BAR=b cmd`) set shell/env
// variables and write nothing — strip them and classify the real command.
// Session analysis: ~68 confirms/14d, each unique path re-prompting even with
// "Allow for this session". Values with spaces must be quoted; a bare
// assignment with no command classifies as read.
// ponytail: segments never contain `;|&` (split upstream), so value chars may exclude them.
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|])*(?:\s+|$)/;

// Pure flow-control keywords carry no side effects; loop/body segments still
// classify individually, so skipping them (like env assignments) keeps
// `while IFS= read -r f; do jq …` session-analysis loops readable. A writer
// inside the body (`do rm -rf x`) still hits the writer tier after the skip.
const FLOW_KEYWORD = /^(?:while|until|do|done)(?:\s+|$)/;

// sed read-only gate. sed writes to stdout unless: -i/--in-place (in-place
// edit, caught earlier as write), the `w` command/flag (writes a file), the
// `e` command or s-flag (EXECUTES the pattern space as a shell command), or
// -f/--file (script from a file the classifier cannot inspect — a
// repo-controlled script can carry `w`). Everything else is stdout-only.
// The `e` probe skips `-e` (script flag) by requiring a non-letter, non-dash
// char before `e`; patterns like `/end/`, `s/a/e/` (replacement `e` between
// slashes) and words containing `e` don't match.
// s-command flag tails: s<delim>…<delim>…<delim><flags>. The `e` flag EXECUTES
// the pattern space as a shell command and `w` writes to a file — both dangerous
// even when adjacent to other flags (`ge`, `gw`), which the letter-anchored
// e/w probes miss. Same-delimiter backreference keeps unrelated `s` words
// ("else", "set") out; `\\.` skips escaped delimiters.
const S_COMMAND_FLAGS = /s([^\w\s])(?:\\.|(?!\1)[\s\S])*?\1(?:\\.|(?!\1)[\s\S])*?\1([a-z0-9]*)/gi;

function isSedReadOnly(inspection: string): boolean {
  if (/(?:^|\s)-[a-zA-Z]*[if][a-zA-Z]*\b|--in-place\b|--file\b/i.test(inspection)) return false;
  // w at ANY letter boundary: `w file`, glued `1wout` (GNU sed needs no space),
  // flag-cluster `gw`/`ew`, patterns like `/web/` — all confirm; only
  // word-interior w ("twelve") is provably not the w command/flag.
  if (/(?<![A-Za-z])w|w(?![A-Za-z])/i.test(inspection)) return false;
  // e probe: command separators `;` and `}` are valid followers (`e;p` executes).
  if (/(?:^|[^A-Za-z-])e(?:[\s;}]|$|['"])/i.test(inspection)) return false;
  for (const m of inspection.matchAll(S_COMMAND_FLAGS)) {
    if (/[ew]/i.test(m[2])) return false;
  }
  return true;
}

// Strip xargs's own flags so the payload command can be classified:
// separate-value shorts (-I {}, -n 2, -a f, -L k, -P p, -s c, -E e), long opts
// with separate values (--arg-file in), attached clusters (-0 -r -n2 -I{}),
// and long opts attached or with =value (--null, --arg-file=in). A valueless
// long opt followed by the payload (--null grep) may eat one payload token →
// falls to confirm. Conservative either way.
function xargsPayload(inspection: string): string {
  let rest = inspection.replace(/^xargs\b/i, "").trim();
  for (;;) {
    const next = rest
      .replace(/^-[ILnPsaE]\s+(?:"[^"]*"|'[^']*'|\S+)\s*/i, "")
      .replace(/^--[a-z-]+\s+(?:"[^"]*"|'[^']*'|\S+)\s*/i, "")
      .replace(/^--?[0-9A-Za-z?{}=]+\s*/, "")
      .replace(/^--[a-z-]+(?:=\S*)?\s*/i, "");
    if (next === rest) break;
    rest = next;
  }
  return rest.trim();
}

function classifySegment(seg: string): CommandDisposition {
  let inspection = seg;
  let gitEnvArmed = false;
  for (;;) {
    const stripped = inspection.replace(ENV_ASSIGNMENT, "").replace(FLOW_KEYWORD, "");
    if (stripped === inspection) break;
    if (/^\s*GIT_[A-Z_]*=/.test(inspection)) gitEnvArmed = true;
    inspection = stripped;
  }
  inspection = inspection.replace(/^\S*\/(?=[^/\s]+(?:\s|$))/, "").trim();
  if (!inspection) return "read"; // bare env assignment — sets a variable, writes nothing
  if (/^git\s+/i.test(inspection)) {
    return classifyGitSegment(inspection, gitEnvArmed);
  }
  // xargs executes a payload command — classify the payload, not xargs itself:
  // `grep -l x | xargs grep y` reads, `| xargs rm` still hits the writer tier,
  // `xargs sh -c …` confirms.
  if (/^xargs\b/i.test(inspection)) {
    const payload = xargsPayload(inspection);
    if (!payload) return "read";
    return classifySegment(payload);
  }
  // command/type/which: only pure executable lookups are reads. POSIX `command NAME`
  // EXECUTES NAME, so bare `command` stays a writer wrapper (`command rm x` must block);
  // only `command -v/-V` is a lookup (reviewer critical finding, 0.11.3).
  if (/^(?:type|which)\b/i.test(inspection) || /^command\s+-[vV]\b/i.test(inspection)) return "read";
  if (/^(?:(?:rm|rmdir|mv|cp|mkdir|touch|chmod|chown|ln|install|truncate|dd|mktemp|command)|sudo|env|nohup|time)\b/i.test(inspection)) return "write";
  if (/^sed\b/i.test(inspection)) {
    if (/\s(?:-i\S*|--in-place(?:=\S*)?)(?:\s|$)/i.test(inspection) || /\b(?:\d+)?w\s+/i.test(inspection) || /\/w\s/i.test(inspection) || /(?:^|[^A-Za-z-])\d+w[a-zA-Z0-9.]/i.test(inspection)) return "write";
    return isSedReadOnly(inspection) ? "read" : "confirm";
  }
  if (/^tee\b/i.test(inspection)) return "write";
  // perl/ruby in-place edits are the `sed -i` equivalent: `perl -pi -e 's/a/b/' f`
  // (also -i, -ni, -pi.bak with an attached backup suffix). Live-caught: it
  // reached the confirm tier and a "user" approval silently mutated a file
  // during read-only planning. A flag cluster without `i` (`-ne`, `-e`, `-c`)
  // only writes stdout and stays at the generic interpreter tier.
  if (/^(?:\S+\/)?(?:perl|ruby)\b/i.test(inspection) && /(?:^|\s)-[a-zA-Z]*i[a-zA-Z]*(?:[.\w]+)?(?:\s|$)/i.test(inspection)) return "write";
  // tar: list (-t, --list) and stdout-extract (-x…O, -O, --to-stdout) only read.
  // Bare -x extracts to the filesystem → confirm; writers (-c) → confirm.
  if (/^tar\b/i.test(inspection)) {
    // Execute-class options — never auto-run: --to-command=CMD runs CMD per
    // extracted member; -I/--use-compress-program=CMD runs CMD as the
    // compress/decompress program (`tar -tf a.tar -I sh` looks like a read).
    if (/--to-command\b/i.test(inspection) || /--use-compress-program\b/i.test(inspection) || /(?:^|\s)-\S*I/i.test(inspection)) return "confirm";
    const letters = inspection.match(/^tar\s+(?:--\S+\s+)*-?([a-zA-Z]+)/i)?.[1]?.toLowerCase() ?? "";
    const toStdout = /(?:^|\s)-(?:o\b|--to-stdout\b)/i.test(inspection);
    if (letters.includes("t") || /--list\b/i.test(inspection) || (letters.includes("x") && (letters.includes("o") || toStdout))) return "read";
    return "confirm";
  }
  if (/^find\b/i.test(inspection) && /-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/i.test(inspection)) return "write";
  // Catch sort -o in any short-option form: standalone -o, combined -no/-on, and --output=.
  if (/^sort\b/i.test(inspection) && (/(?:^|\s)-[a-zA-Z]*o[a-zA-Z]*(?:\s|=|$)/i.test(inspection) || /--output(?:=|\s)/i.test(inspection))) return "write";
  // awk is a Turing-complete interpreter (system(), | getline, print>redirect) — never auto-allow.
  return /^(?:rg|grep|find|fd|ls|pwd|cat|head|tail|wc|sort|uniq|cut|echo|printf|jq|strings|stat|file|du|tree|lsof|basename|dirname|realpath|cd|read|diff|cmp)\b/i.test(inspection) ? "read" : "confirm";
}

function preferenceString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Validate a raw object as PlanPreferences (shared by the settings.json and
 *  legacy-file load paths). Accepts v3 and migrates the v2 shape. */
function parsePreferences(parsed: Record<string, any> | undefined): PlanPreferences | undefined {
  if (!parsed || typeof parsed !== "object") return undefined;
  const base = {
    version: 3 as const,
    planModel: preferenceString(parsed.planModel),
    goalModel: preferenceString(parsed.goalModel),
    fallbackModels: Array.isArray(parsed.fallbackModels)
      ? parsed.fallbackModels.filter((m: unknown): m is string => typeof m === "string" && m.trim().length > 0)
      : undefined,
    autoFlow: typeof parsed.autoFlow === "boolean" ? parsed.autoFlow : undefined,
    workspaceGuard: isWorkspaceGuardPolicy(parsed.workspaceGuard) ? parsed.workspaceGuard : undefined,
    flowIsolation: parsed.flowIsolation === "worktree" || parsed.flowIsolation === "off" ? parsed.flowIsolation : undefined,
  };
  if (parsed.version === 3 || parsed.version === undefined) {
    // Missing version = hand-written settings (the README examples carry no
    // version key) — treat as the current shape rather than ignoring the file.
    return { ...base, planThinking: isThinkingLevel(parsed.planThinking) ? parsed.planThinking : undefined };
  }
  // v2: per-mode defaults + per-model map. Keep the plan thinking level; drop
  // normal-mode model/thinking (normal mode now follows stock Pi).
  if (parsed.version === 2 && isThinkingLevel(parsed.defaults?.planThinking)) {
    return { ...base, planThinking: parsed.defaults.planThinking };
  }
  return undefined;
}

async function loadPreferences(): Promise<PlanPreferences | undefined> {
  // Canonical: the "pi-plan" key in Pi's global settings.json.
  try {
    const settings = JSON.parse(await readFile(settingsFile(), "utf8")) as Record<string, any>;
    const parsed = parsePreferences(settings?.["pi-plan"]);
    if (parsed) return parsed;
  } catch { /* absent or corrupt — fall through */ }
  // One-time migration from the legacy preferences.json.
  try {
    const legacy = parsePreferences(JSON.parse(await readFile(legacyPreferencesFile(), "utf8")));
    if (!legacy) return undefined;
    await savePreferences(legacy);
    try { await rename(legacyPreferencesFile(), `${legacyPreferencesFile()}.migrated`); } catch { /* backup kept; retried next start */ }
    return legacy;
  } catch {
    return undefined;
  }
}

async function savePreferences(preferences: PlanPreferences): Promise<void> {
  const file = settingsFile();
  await mkdir(path.dirname(file), { recursive: true });
  // Read-modify-write: preserve every other key in settings.json. A corrupt
  // file is never silently discarded — back it up before overwriting.
  let settings: Record<string, unknown> = {};
  let corrupt = false;
  try {
    settings = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) { settings = {}; corrupt = true; }
  } catch {
    settings = {};
    await access(file).then(() => { corrupt = true; }, () => {}); // absent ≠ corrupt
  }
  if (corrupt) {
    try { await rename(file, `${file}.corrupt`); } catch { /* unrenamable — last resort overwrites */ }
  }
  settings["pi-plan"] = preferences;
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  try {
    await rename(tmp, file);
  } catch (e) {
    try { await unlink(tmp); } catch { /* best-effort cleanup */ }
    throw e;
  }
}

function isReviewFinding(value: unknown): value is ReviewFinding {
  const finding = value as ReviewFinding;
  return !!finding && ["critical", "high", "medium", "low"].includes(finding.severity) &&
    typeof finding.file === "string" && finding.file.trim().length > 0 && Number.isInteger(finding.line) && finding.line > 0 &&
    typeof finding.issue === "string" && finding.issue.trim().length > 0 &&
    typeof finding.evidence === "string" && finding.evidence.trim().length > 0 &&
    typeof finding.expectedBehavior === "string" && finding.expectedBehavior.trim().length > 0 &&
    typeof finding.suggestedFix === "string" && finding.suggestedFix.trim().length > 0 &&
    typeof finding.acceptanceCriteria === "string" && finding.acceptanceCriteria.trim().length > 0 &&
    typeof finding.blocking === "boolean";
}

function isReviewResult(value: unknown): value is { summary: string; findings: ReviewFinding[] } {
  const result = value as { summary: string; findings: ReviewFinding[] };
  return !!result && typeof result.summary === "string" && result.summary.trim().length > 0 &&
    Array.isArray(result.findings) && result.findings.every(isReviewFinding);
}

function checkpointLabel(checkpoint: RewindCheckpoint): string {
  const prompt = checkpoint.prompt.trim().replace(/\s+/g, " ") || "(empty prompt)";
  return `${new Date(checkpoint.timestamp).toLocaleString()} · ${prompt.slice(0, 90)}`;
}

function checkpointFromEntry(entry: any): RewindCheckpoint | undefined {
  const checkpoint = entry?.type === "custom" && entry.customType === REWIND_CHECKPOINT_TYPE ? entry.data : undefined;
  if (!checkpoint || typeof checkpoint !== "object") return undefined;
  if (typeof checkpoint.promptEntryId !== "string" || typeof checkpoint.prompt !== "string" || typeof checkpoint.timestamp !== "string") return undefined;
  if (!/^[0-9a-f]{7,64}$/i.test(checkpoint.baseline)) return undefined;
  // New format: external payload file (no inline patches needed)
  if (typeof checkpoint.patchFile === "string") return { ...checkpoint, untrackedSnapshotVersion: 1 } as RewindCheckpoint;
  // Legacy format: inline patch payloads
  if (typeof checkpoint.cachedPatch === "string" && typeof checkpoint.unstagedPatch === "string" && typeof checkpoint.untrackedSnapshot === "string") return { ...checkpoint, untrackedSnapshotVersion: 1 } as RewindCheckpoint;
  return undefined;
}

export default function piPlanExtension(pi: ExtensionAPI): void {
  let planModeEnabled = false;
  // Session-scoped allows chosen in the plan-mode approval prompt. Keyed by
  // tool name (custom tools) or "bash:<first token of command>" — cleared when
  // plan mode toggles, since the approval was scoped to this plan session.
  const planSessionAllows = new Set<string>();
  const rememberPlanAllow = (key: string) => planSessionAllows.add(key);
  const clearPlanSessionAllows = () => planSessionAllows.clear();
  let toolsBeforePlan: string[] | undefined;
  /** Model + thinking active before entering plan mode — restored on leave, so
   *  toggling plan mode never loses the user's normal-mode (stock Pi) choice. */
  let prePlanModel: string | undefined;
  let prePlanThinking: ThinkingLevel | undefined;
  let lastPlanPath: string | undefined;
  let lastPlanTitle: string | undefined;
  let lastPlanStatus: PlanStatus | undefined;
  let applyingStoredThinking = false;
  let applyingStoredModel = false;
  /** Deferred-retry state: when the configured per-mode model isn't in the
   *  registry yet (late-loading provider like 9router), schedule one retry.
   *  Cleared by the 9router:models-loaded event or the timeout firing. */
  let pendingModelApply = false;
  let modelRetryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Failed plan-model registry lookups in a row — bounded so a typo'd model in
   *  settings can't toast every 1.5s forever. Reset when providers reload or
   *  a new plan model is set. */
  let planModelRetries = 0;
  /** Most-recent ExtensionContext, used by the models-loaded event callback. */
  let lastCtx: ExtensionContext | undefined;
  /** One-shot retry for a per-mode model skipped at startup because auth wasn't
   *  configured yet (e.g. before /login). Armed once on the first auth failure,
   *  consumed once on the next prompt — never re-armed, so it can't loop or
   *  override an in-session /model pick. Core emits no login event, so the next
   *  prompt (after /login refreshes the snapshot) is the trigger. */
  let pendingAuthApply = false;
  let authApplyDone = false;
  // Fallback-model chain state (overload/rate-limit resilience).
  let fallbackIndex = 0;
  /** Model ref active before the first fallback switch — restored on success. */
  let primaryModelRef: string | undefined;
  /** Set on successful write_plan, cleared after first agent_settled prompt. */
  let planReadyForReview = false;
  /** Suppress --plan flag during fresh-session handoff. */
  let executionHandoff = false;
  let flow: FlowState | undefined;
  let flowController: AbortController | undefined;
  /** Abort controller for an in-flight worktree isolation child (implement/fix). */
  let isolationController: AbortController | undefined;
  /** This session's own file, excluded from workspace-conflict scans. */
  let leaseOwnSessionFile: string | undefined;
  let preferences: PlanPreferences | undefined;
  let plansDir = DEFAULT_PLAN_DIR;
  let reviewTimer: ReturnType<typeof setTimeout> | undefined;
  let writePlanInProgress = false;
  let specGateActive = false;
  let specGatePlanMode = false;
  let specPath: string | undefined;
  let goal: GoalState | undefined;

  // ── UI helpers ──────────────────────────────────────────────

  function clearPlanWidget(ctx: ExtensionContext): void {
    ctx.ui.setWidget(STATUS_KEY, undefined);
  }

  function isFlowActive(): boolean {
    return !!flow && !["done", "stopped"].includes(flow.phase);
  }

  function updateFooter(ctx: ExtensionContext): void {
    const flowStatus = isFlowActive()
      ? `flow: ${flow!.phase} · review ${flow!.reviewPass}/${MAX_REVIEW_PASSES}`
      : undefined;
    const goalStatus = goal?.active
      ? `goal · turn ${goal.turns}/${goal.maxTurns}${goal.paused ? " (paused)" : ""}`
      : undefined;
    const label = flowStatus ?? goalStatus ?? (planModeEnabled ? "Plan mode" : undefined);
    ctx.ui.setStatus(STATUS_KEY, label ? ctx.ui.theme.fg("accent", label) : undefined);
  }

  function persistState(): void {
    pi.appendEntry("pi-plan", {
      enabled: planModeEnabled,
      toolsBeforePlan,
      lastPlanPath,
      lastPlanTitle,
      lastPlanStatus,
      planReadyForReview,
      specGateActive,
      specGatePlanMode,
      specPath,
      flow,
      goal,
      prePlanModel,
      prePlanThinking,
    } satisfies PlanState);
  }

  async function persistPreferences(): Promise<void> {
    if (!preferences) return;
    try { await savePreferences(preferences); } catch { /* best-effort persist */ }
  }

  // ponytail: shared state restore — session_start and session_tree both need this
  function restoreStateFromBranch(ctx: ExtensionContext): void {
    const branch = ctx.sessionManager.getBranch();
    const saved = branch
      .filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "pi-plan")
      .pop() as { data?: PlanState } | undefined;
    if (!saved?.data) {
      // ponytail: no saved entry for this branch — reset ALL branch-scoped state
      // so the subsequent persistState() in session_tree doesn't leak the
      // previous branch's workflow or plan mode into the selected branch.
      flow = undefined;
      planModeEnabled = false;
      lastPlanPath = undefined;
      lastPlanTitle = undefined;
      lastPlanStatus = undefined;
      planReadyForReview = false;
      toolsBeforePlan = undefined;
      specGateActive = false;
      specGatePlanMode = false;
      specPath = undefined;
      goal = undefined;
      prePlanModel = undefined;
      prePlanThinking = undefined;
      return;
    }
    // ponytail: treat saved state as authoritative — no ?? fallback to
    // previous module state, which leaks state across unrelated branches.
    planModeEnabled = saved.data.enabled ?? false;
    toolsBeforePlan = saved.data.toolsBeforePlan;
    lastPlanPath = saved.data.lastPlanPath;
    lastPlanTitle = saved.data.lastPlanTitle;
    lastPlanStatus = saved.data.lastPlanStatus;
    planReadyForReview = typeof saved.data.planReadyForReview === "boolean" ? saved.data.planReadyForReview : false;
    specGateActive = saved.data.specGateActive === true;
    specGatePlanMode = saved.data.specGatePlanMode === true;
    specPath = typeof saved.data.specPath === "string" ? saved.data.specPath : undefined;
    flow = saved.data.flow ?? undefined;
    goal = saved.data.goal ?? undefined;
    prePlanModel = typeof saved.data.prePlanModel === "string" ? saved.data.prePlanModel : undefined;
    prePlanThinking = typeof saved.data.prePlanThinking === "string" && isThinkingLevel(saved.data.prePlanThinking) ? saved.data.prePlanThinking : undefined;
  }

  function enablePlanTools(): void {
    const baseline = [...new Set([...(toolsBeforePlan ?? pi.getActiveTools()), PLAN_TOOL])];
    toolsBeforePlan = baseline;
    // ponytail: preserve active read tools, remove mutators. ask_user_question is read-only/no-mutate so survives naturally.
    pi.setActiveTools([
      ...baseline.filter((t) => !BLOCKED_TOOLS.has(t)),
    ]);
  }

  function restoreTools(): void {
    if (toolsBeforePlan) pi.setActiveTools(toolsBeforePlan);
    toolsBeforePlan = undefined;
  }

  function applyThinking(level: ThinkingLevel): void {
    applyingStoredThinking = true;
    try {
      pi.setThinkingLevel(level);
    } finally {
      applyingStoredThinking = false;
    }
  }

  function currentModelRef(ctx: ExtensionContext): string | undefined {
    return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  }

  /** Schedule a single deferred retry of applyPlanModeConfig (clears any prior). */
  function scheduleModelRetry(ctx: ExtensionContext): void {
    if (modelRetryTimer) clearTimeout(modelRetryTimer);
    pendingModelApply = true;
    // ponytail: heuristic 1.5s fallback; 9router:models-loaded fires sooner
    modelRetryTimer = setTimeout(() => {
      modelRetryTimer = undefined;
      pendingModelApply = false;
      void applyPlanModeConfig(ctx);
    }, 1500);
    modelRetryTimer.unref?.();
  }

  /** Apply the global plan model + thinking. Only ever called while plan mode is
   *  active — normal mode stays stock Pi (session /model, Ctrl+S default).
   *  Records the pre-plan model/thinking once so leaving plan mode restores it. */
  async function applyPlanModeConfig(ctx: ExtensionContext): Promise<void> {
    if (!planModeEnabled) return;
    if (prePlanModel === undefined) prePlanModel = currentModelRef(ctx);
    if (prePlanThinking === undefined) prePlanThinking = pi.getThinkingLevel();

    const target = preferences?.planModel;
    if (target) {
      const parsed = parseModel(target);
      const model = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.id) : undefined;
      if (!model) {
        // Warn once; keep retrying quietly a few times, then give up until a
        // provider reload or a new /plan-model restarts the attempts.
        if (planModelRetries === 0) {
          ctx.ui.notify(`Configured plan model not loaded yet: ${target}. Will retry when providers are ready.`, "info");
        }
        if (planModelRetries < 3) {
          planModelRetries++;
          scheduleModelRetry(ctx);
        }
      } else if (target !== currentModelRef(ctx)) {
        planModelRetries = 0;
        applyingStoredModel = true;
        try {
          const ok = await pi.setModel(model); // returns false (not throw) when no API key
          if (!ok) {
            ctx.ui.notify(`No API key for ${target}; plan model switch skipped — will retry after /login.`, "warning");
            // One-shot retry so /login can activate it on the next prompt.
            if (!authApplyDone) pendingAuthApply = true;
          } else {
            ctx.ui.notify(`Plan model: ${target}`, "info");
          }
        } catch (error) {
          ctx.ui.notify(`Plan model switch failed: ${String(error)}`, "warning");
        } finally {
          applyingStoredModel = false;
        }
      }
    }
    const thinking = preferences?.planThinking;
    if (thinking) applyThinking(thinking);
  }

  /** Switch back to the model active before plan mode. Plan-model config is
   *  unchanged by in-plan picks, so the snapshot is always the restore target. */
  async function restorePrePlanModel(ctx: ExtensionContext): Promise<void> {
    if (!prePlanModel || prePlanModel === currentModelRef(ctx)) return;
    const parsed = parseModel(prePlanModel);
    const model = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.id) : undefined;
    if (!model) return;
    applyingStoredModel = true;
    try { await pi.setModel(model); } catch { /* keep current model */ }
    finally { applyingStoredModel = false; }
  }

  function restorePrePlanThinking(): void {
    // Anything the thinking level became during plan mode (our apply, a model
    // clamp, or a temporary /thinking pick) is reverted to the pre-plan level.
    if (prePlanThinking && pi.getThinkingLevel() !== prePlanThinking) {
      applyThinking(prePlanThinking);
    }
  }

  /** Leave plan mode: restore the model/thinking that were active before it. */
  async function restorePrePlan(ctx: ExtensionContext, consume = true): Promise<void> {
    await restorePrePlanModel(ctx);
    restorePrePlanThinking();
    if (consume) {
      prePlanModel = undefined;
      prePlanThinking = undefined;
    }
  }

  async function enterPlanMode(ctx: ExtensionContext): Promise<void> {
    planModeEnabled = true;
    planModelRetries = 0;
    clearPlanSessionAllows();
    // ponytail: after approval, start fresh plan path
    if (lastPlanStatus === "approved" || lastPlanStatus === "executing") {
      // ponytail: re-entry discards the old flow — abort its in-flight
      // controller and clear the pending review timer so stale timers don't
      // fire against the discarded flow.
      flow = undefined;
      flowController?.abort();
      flowController = undefined;
      isolationController?.abort();
      isolationController = undefined;
      if (reviewTimer) clearTimeout(reviewTimer);
      reviewTimer = undefined;
      lastPlanPath = undefined;
      lastPlanTitle = undefined;
      lastPlanStatus = undefined;
    }
    enablePlanTools();
    await applyPlanModeConfig(ctx);
    updateFooter(ctx);
    clearPlanWidget(ctx);
    persistState();
    ctx.ui.notify(
      `Plan mode enabled. Plans will be written to ${expandPlansDir(plansDir)}/`,
      "info",
    );
  }

  async function leavePlanMode(
    ctx: ExtensionContext,
    restore = true,
  ): Promise<void> {
    planModeEnabled = false;
    clearPlanSessionAllows();
    planReadyForReview = false;
    restoreTools();
    if (restore) await restorePrePlan(ctx);
    updateFooter(ctx);
    clearPlanWidget(ctx);
    persistState();
    ctx.ui.notify("Plan mode disabled.", "info");
  }

  async function activateSpecGate(file: string, ctx: ExtensionContext): Promise<void> {
    specGatePlanMode = planModeEnabled;
    specGateActive = true;
    specPath = file;
    if (!planModeEnabled) await enterPlanMode(ctx);
    persistState();
  }

  async function approveSpecGate(ctx: ExtensionContext): Promise<string | undefined> {
    if (!specGateActive || !specPath) return undefined;
    const approvedPath = specPath;
    specGateActive = false;
    specPath = undefined;
    const keepPlanMode = specGatePlanMode;
    specGatePlanMode = false;
    if (!keepPlanMode) await leavePlanMode(ctx);
    else persistState();
    ctx.ui.notify("Specs approved; write gate released.", "info");
    return approvedPath;
  }

  // ── Commands ────────────────────────────────────────────────

  async function handlePlanCommand(
    args: string,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (args.trim().length > 0) {
      ctx.ui.notify(
        "/plan does not take arguments; use /plan or Ctrl+Alt+P to toggle plan mode.",
        "warning",
      );
      return;
    }
    if (planModeEnabled) {
      if (specGateActive) return ctx.ui.notify("/specs gate is active. Run /specs-approve before leaving plan mode.", "warning");
      await leavePlanMode(ctx);
    } else await enterPlanMode(ctx);
  }

  function checkpoints(ctx: ExtensionContext): RewindCheckpoint[] {
    return ctx.sessionManager.getBranch().flatMap((entry) => {
      const checkpoint = checkpointFromEntry(entry);
      return checkpoint ? [checkpoint] : [];
    }).slice(-MAX_REWIND_CHECKPOINTS);
  }

  async function rewindFlow(ctx: ExtensionContext): Promise<void> {
    if (!flow) return ctx.ui.notify("No rewind checkpoint is available.", "warning");
    if (ctx.hasUI && !await ctx.ui.confirm("Rewind workflow?", "Current changes will be stashed, then the workflow baseline restored.", { blockedKind: "permission" })) return;
    const activeFlow = flow;
    const result = await withFileMutationQueue(path.join(ctx.cwd, ".git", "pi-plan-rewind"), () => rewindToFlowBaseline(ctx.cwd, activeFlow));
    flow = undefined;
    if (lastPlanPath) lastPlanStatus = "approved";
    planReadyForReview = false;
    persistState();
    updateFooter(ctx);
    ctx.ui.notify(`Rewound. Backup: ${result.stash}.`, "info");
  }

  async function rewind(ctx: ExtensionCommandContext): Promise<void> {
    if (!ctx.isIdle()) return ctx.ui.notify("Rewind is available after the active agent settles.", "warning");
    if (!ctx.hasUI) return ctx.ui.notify("Rewind checkpoint selection requires an interactive UI.", "warning");
    const available = checkpoints(ctx);
    if (available.length === 0) {
      try { await rewindFlow(ctx); } catch (error) { ctx.ui.notify(`Rewind failed: ${String(error)}`, "error"); }
      return;
    }
    const labels = available.map(checkpointLabel);
    const selected = await ctx.ui.select("Rewind to prompt:", flow ? ["Workflow baseline", ...labels] : labels, { blockedKind: "question" });
    if (selected === "Workflow baseline") {
      try { await rewindFlow(ctx); } catch (error) { ctx.ui.notify(`Rewind failed: ${String(error)}`, "error"); }
      return;
    }
    const checkpoint = selected === undefined ? undefined : available[labels.indexOf(selected)];
    if (!checkpoint) return;
    const action = await ctx.ui.select("Rewind action:", ["Restore conversation", "Restore code", "Restore code and conversation"], { blockedKind: "question" });
    if (!action) return;
    try {
      if (action === "Restore code and conversation") await validateRewindCheckpoint(ctx.cwd, checkpoint);
      if (action !== "Restore code") {
        const prompt = ctx.sessionManager.getEntry(checkpoint.promptEntryId);
        const navigation = await ctx.navigateTree(prompt?.parentId ?? checkpoint.promptEntryId);
        if (navigation.cancelled) return ctx.ui.notify("Conversation rewind cancelled.", "info");
        ctx.ui.setEditorText(checkpoint.prompt);
      }
      if (action !== "Restore conversation") {
        const result = await withFileMutationQueue(path.join(ctx.cwd, ".git", "pi-plan-rewind"), () => restoreRewindCheckpoint(ctx.cwd, checkpoint));
        ctx.ui.notify(`Code restored. Backup: ${result.stash}.`, "info");
      }
    } catch (error) {
      ctx.ui.notify(`Rewind failed: ${String(error)}`, "error");
    }
  }

  function installRewindShortcut(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    const previous = ctx.ui.getEditorComponent();
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
      const handleInput = editor.handleInput.bind(editor);
      let lastEscape = 0;
      editor.handleInput = (data: string) => {
        if ((data === "\u001b\u001b" || (data === "\u001b" && Date.now() - lastEscape < 600)) && ctx.isIdle() && !ctx.ui.getEditorText()) {
          lastEscape = 0;
          ctx.ui.setEditorText("/rewind");
          ctx.ui.notify("Press Enter to choose a rewind checkpoint.", "info");
          return;
        }
        lastEscape = data === "\u001b" ? Date.now() : 0;
        handleInput(data);
      };
      return editor;
    });
  }

  async function beginCurrentSessionExecution(
    ctx: ExtensionContext,
    relativePlan: string,
  ): Promise<void> {
    planModeEnabled = false;
    planReadyForReview = false;
    lastPlanStatus = "approved";
    restoreTools();
    await restorePrePlan(ctx);
    updateFooter(ctx);
    clearPlanWidget(ctx);
    persistState();
    // ponytail: one-shot execution prompt, no persistent execution mode
    pi.sendUserMessage(
      buildExecutionPrompt(relativePlan, "current"),
      { deliverAs: "followUp" },
    );
  }

  /** Worktree isolation is opt-in and only meaningful when pi-subagent is
   *  loaded (its service answers SUBAGENT_REQUEST_EVENT). */
  function flowIsolationEnabled(): boolean {
    return preferences?.flowIsolation === "worktree";
  }

  /** Drop a stale `/plan-approve` prefill before auto-starting, so a later
   *  typed command cannot be concatenated onto it (a prefilled editor plus a
   *  typed command produced "Usage: /plan-approve …" in live testing).
   *  Untouched unless the editor holds exactly that command. */
  function clearApprovalPrefill(ctx: ExtensionContext): void {
    if (ctx.hasUI && ctx.ui.getEditorText?.().trim() === "/plan-approve") ctx.ui.setEditorText("");
  }

  /** Capture the git baseline the flow diffs against (shared by host and
   *  worktree execution). Returns an error string instead of notifying so the
   *  caller keeps the message style. */
  async function captureFlowBaseline(ctx: ExtensionContext): Promise<{ state: Omit<FlowState, "phase" | "reviewPass"> } | { error: string }> {
    const [head, dirty, cachedPatch, unstagedPatch] = await Promise.all([
      pi.exec("git", ["rev-parse", "HEAD"], { timeout: 5_000 }),
      pi.exec("git", ["status", "--porcelain"], { timeout: 5_000 }),
      pi.exec("git", ["diff", "--cached", "--binary", "HEAD"], { timeout: 30_000 }),
      pi.exec("git", ["diff", "--binary"], { timeout: 30_000 }),
    ]);
    if (head.code !== 0 || !head.stdout.trim()) {
      return { error: "Cannot create workflow: git repository not found (rev-parse HEAD failed)." };
    }
    if (dirty.code !== 0) {
      return { error: "Cannot create workflow: could not capture git status." };
    }
    if (cachedPatch.code !== 0 || unstagedPatch.code !== 0) {
      return { error: "Cannot create workflow: initial dirty patch could not be captured." };
    }
    if (Buffer.byteLength(cachedPatch.stdout, "utf8") + Buffer.byteLength(unstagedPatch.stdout, "utf8") > MAX_DIRTY_PATCH_BYTES) {
      return { error: `Cannot create workflow: initial dirty patch exceeds ${MAX_DIRTY_PATCH_BYTES / 1024} KB. Commit, stash, or reduce existing changes first.` };
    }
    let initialUntrackedSnapshot: string;
    try {
      initialUntrackedSnapshot = await snapshotUntrackedFiles(ctx.cwd);
    } catch (error) {
      return { error: `Cannot create workflow: untracked file snapshot failed (required for change tracking). ${String(error)}` };
    }
    return {
      state: {
        baseline: head.stdout.trim(),
        initialDirty: dirty.stdout.trim(),
        initialCachedPatch: cachedPatch.stdout,
        initialUnstagedPatch: unstagedPatch.stdout,
        initialUntrackedSnapshot,
        initialUntrackedSnapshotVersion: 1,
      },
    };
  }

  /** Text of the last assistant message in a pi-subagent result (the marker
   *  contract lives there, not in the host transcript). */
  function resultAssistantText(result: any): string {
    const messages = Array.isArray(result?.messages) ? result.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      const text = message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("");
      if (text.trim()) return text;
    }
    return "";
  }

  /** Plan content for an isolated child. A fresh worktree is a `git checkout
   *  HEAD`, so untracked files (and `.agents/` typically is untracked) do not
   *  exist there — the plan must be inlined, not referenced by path. */
  async function isolatedPlanBlock(relativePlan: string): Promise<string> {
    if (!lastPlanPath) return `The approved plan is at ${relativePlan}.`;
    try {
      const content = await readFile(lastPlanPath, "utf8");
      const capped = content.length > 80_000 ? `${content.slice(0, 80_000)}\n\n(plan truncated at 80 KB)` : content;
      return `The approved plan was written to ${relativePlan}. That path is untracked and therefore ABSENT from your isolated worktree — the full plan is inlined below:\n\n<<<PLAN\n${capped}\nPLAN`;
    } catch {
      return `The approved plan is at ${relativePlan}.`;
    }
  }

  /** Dispatch one implement/fix phase to a worktree-isolated pi-subagent child.
   *  The child's diff is merged (3-way) into the host checkout on success; the
   *  child's final text carries the verification marker. Conflicts and failed
   *  runs stop the flow — never silently continue. */
  async function runIsolatedPhase(ctx: ExtensionContext, phase: "implement" | "fix"): Promise<void> {
    if (!flow || !lastPlanPath) return;
    const relativePlan = relativeToCwd(ctx.cwd, lastPlanPath);
    const planBlock = await isolatedPlanBlock(relativePlan);
    const findings = flow.blockingFindings ?? [];
    const task = phase === "implement"
      ? `Execute the approved plan. Keep the implementation scoped to the plan, update it if reality differs materially, and run the verification described there.\n\n${planBlock}\n\nFinish your response with [verification: pass] after listing exact checks and outcomes, or [verification: fail] with the blocker.`
      : `Independent review found blocking issues:\n${JSON.stringify(findings, null, 2)}\n\nFix only these evidenced issues to their expected behavior and acceptance criteria, rerun affected checks, and finish with [verification: pass] or [verification: fail].\n\n${planBlock}`;

    const id = crypto.randomUUID();
    isolationController?.abort();
    const controller = new AbortController();
    isolationController = controller;
    flowController = controller;
    ctx.ui.notify(`Workflow ${phase}: running isolated in a git worktree (pi-subagent)…`, "info");

    const response = await new Promise<{ ok: boolean; result?: any; error?: string }>((resolve) => {
      let settled = false;
      let accepted = false;
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: { ok: boolean; result?: any; error?: string }) => { if (!settled) { settled = true; if (hardTimer) clearTimeout(hardTimer); resolve(value); } };
      // Hard timeout so a hung pi-subagent child cannot block the flow forever.
      hardTimer = setTimeout(() => done({ ok: false, error: "Isolated phase timed out after 30 min" }), ISOLATED_HARD_TIMEOUT_MS);
      controller.signal.addEventListener("abort", () => done({ ok: false, error: "Isolated phase cancelled" }), { once: true });
      pi.events.emit(SUBAGENT_REQUEST_EVENT, {
        id,
        agent: "worker",
        task,
        cwd: ctx.cwd,
        readOnly: false,
        sandbox: "worktree",
        merge: "3way",
        instructions: "Implement in the isolated worktree. Do not commit; leave changes in the working tree.",
        signal: controller.signal,
        accept: () => { accepted = true; return true; },
        respond: (reply: any) => {
          if (reply?.id !== id) return;
          done(reply?.ok === true ? { ok: true, result: reply.result } : { ok: false, error: reply?.error ?? "pi-subagent failed" });
        },
      });
      // No listener accepted the event: fail closed (mirrors requestFlowReview).
      queueMicrotask(() => { if (!accepted) done({ ok: false, error: "pi-subagent is unavailable" }); });
    });
    if (isolationController === controller) isolationController = undefined;
    if (flowController === controller) flowController = undefined;
    if (!flow || flow.phase !== phase) return; // stopped/rewound while awaiting
    if (!response.ok) {
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(`Workflow stopped: ${response.error}`, "error");
      return;
    }
    const result = response.result ?? {};
    if (result.mergeStatus === "conflict") {
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(`Workflow stopped: isolated ${phase} patch conflicted with this workspace. ${String(result.mergeError ?? "").slice(0, 400)}`, "error");
      return;
    }
    if (result.mergeStatus !== "applied") {
      // Older pi-subagent without request-level sandbox: the child edited the
      // shared checkout instead of an isolated worktree. Fail closed.
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(`Workflow stopped: isolation unavailable (pi-subagent did not run ${phase} in a worktree). Update @bacnh85/pi-subagent or set pi-plan.flowIsolation to "off".`, "error");
      return;
    }
    const verification = resultAssistantText(result);
    flow.verificationSummary = verification.slice(-2_000);
    if (!/\[verification:\s*pass\]/i.test(verification) || /\[verification:\s*fail\]/i.test(verification)) {
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(/\[verification:\s*fail\]/i.test(verification)
        ? "Workflow stopped: verification failed."
        : "Workflow stopped: verification evidence marker missing.", "error");
      return;
    }
    await advanceFlowAfterVerification(ctx);
  }

  async function beginNewSessionExecution(
    ctx: ExtensionCommandContext,
    withFlow = false,
  ): Promise<void> {
    if (!lastPlanPath) {
      ctx.ui.notify("No approved plan is available to execute.", "error");
      return;
    }

    await ctx.waitForIdle();
    const planPathToExecute = lastPlanPath;
    const planTitleToExecute = lastPlanTitle;
    const relativePlan = relativeToCwd(ctx.cwd, planPathToExecute);
    const parentSession = ctx.sessionManager.getSessionFile();
    const priorFlow = flow;
    if (withFlow) {
      const captured = await captureFlowBaseline(ctx);
      if ("error" in captured) {
        ctx.ui.notify(captured.error, "error");
        return;
      }
      flow = { ...captured.state, phase: "implement", reviewPass: 0, execution: flowIsolationEnabled() ? "worktree" : "host" };
    }
    const state: PlanState = {
      enabled: false,
      lastPlanPath: planPathToExecute,
      lastPlanTitle: planTitleToExecute,
      lastPlanStatus: "approved",
      planReadyForReview: false,
      flow,
    };

    executionHandoff = true;
    try {
      if (withFlow && flow?.execution === "worktree") {
        persistState();
        updateFooter(ctx);
        await runIsolatedPhase(ctx, "implement");
        return;
      }
      const result = await ctx.newSession({
        parentSession,
        setup: async (sessionManager) => { sessionManager.appendCustomEntry("pi-plan", state); },
        withSession: async (replacementCtx) => replacementCtx.sendUserMessage(
          buildExecutionPrompt(relativePlan, "new", withFlow),
        ),
      });
      if (result.cancelled) {
        if (flow) flow.phase = "stopped";
        ctx.ui.notify("New-session execution cancelled.", "info");
      }
    } catch (error) {
      if (withFlow) {
        flow = priorFlow;
        persistState();
      }
      throw error;
    } finally {
      executionHandoff = false;
    }
  }


  function latestAssistantText(ctx: ExtensionContext): string {
    const branch = ctx.sessionManager.getBranch() as any[];
    for (let i = branch.length - 1; i >= 0; i--) {
      const item = branch[i];
      if (!item || typeof item !== "object" || !("message" in item)) continue;
      const message = item?.type === "message" ? item.message : undefined;
      if (message?.role === "user") return "";
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      return message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("");
    }
    return "";
  }

  async function requestFlowReview(ctx: ExtensionContext): Promise<{ ok: boolean; findings?: ReviewFinding[]; error?: string }> {
    if (!flow || !lastPlanPath) return { ok: false, error: "Workflow state is incomplete" };
    try { await access(lastPlanPath); } catch { return { ok: false, error: `Plan file not found: ${lastPlanPath}` }; }
    const id = crypto.randomUUID();
    let reviewState: "IDLE" | "ACCEPTED" | "RESOLVED" | "TIMED_OUT" = "IDLE";
    let resolve!: (value: { ok: boolean; findings?: ReviewFinding[]; error?: string }) => void;
    const result = new Promise<{ ok: boolean; findings?: ReviewFinding[]; error?: string }>((done) => { resolve = done; });
    flowController?.abort();
    const controller = new AbortController();
    flowController = controller;
    if (reviewTimer) clearTimeout(reviewTimer);

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (reviewTimer === idleTimer) reviewTimer = undefined;
      if (flowController === controller) flowController = undefined;
    };
    controller.signal.addEventListener("abort", () => {
      if (reviewState !== "IDLE" && reviewState !== "ACCEPTED") return;
      reviewState = "RESOLVED";
      cleanup();
      resolve({ ok: false, error: "Reviewer cancelled" });
    }, { once: true });

    const timeout = (reason: "idle" | "hard") => {
      if (reviewState === "IDLE" || reviewState === "ACCEPTED") {
        reviewState = "TIMED_OUT";
        controller.abort();
        cleanup();
        resolve({ ok: false, error: `Reviewer ${reason} timeout` });
      }
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => timeout("idle"), REVIEW_INACTIVITY_TIMEOUT_MS);
      reviewTimer = idleTimer;
    };
    resetIdle();
    hardTimer = setTimeout(() => timeout("hard"), REVIEW_HARD_TIMEOUT_MS);

    let untrackedDelta = "";
    try {
      type SnapshotEntry = { path: string; hash: string; content: string; mode?: number; kind?: string };
      const currentRaw = await snapshotUntrackedFiles(ctx.cwd);
      const beforeEntries = (flow.initialUntrackedSnapshot ? JSON.parse(flow.initialUntrackedSnapshot) as SnapshotEntry[] : []).filter((entry) => entry.kind !== "dir");
      const currentEntries = (currentRaw ? JSON.parse(currentRaw) as SnapshotEntry[] : []).filter((entry) => entry.kind !== "dir");
      const before = new Map<string, SnapshotEntry>(beforeEntries.map((entry) => [entry.path, entry]));
      const current = new Map<string, SnapshotEntry>(currentEntries.map((entry) => [entry.path, entry]));
      const paths = new Set([...before.keys(), ...current.keys()]);
      let usedBytes = 0;
      const changes: unknown[] = [...paths].flatMap<unknown>((file) => {
        const oldEntry = before.get(file);
        const newEntry = current.get(file);
        if (oldEntry?.hash === newEntry?.hash && oldEntry?.mode === newEntry?.mode) return [];
        const change = {
          path: file,
          before: oldEntry ? Buffer.from(oldEntry.content, "base64").toString("utf8").slice(0, 2_000) : null,
          after: newEntry ? Buffer.from(newEntry.content, "base64").toString("utf8").slice(0, 2_000) : null,
          beforeMode: oldEntry?.mode,
          afterMode: newEntry?.mode,
        };
        const bytes = Buffer.byteLength(JSON.stringify(change), "utf8");
        if (usedBytes + bytes <= MAX_UNTRACKED_REVIEW_BYTES) {
          usedBytes += bytes;
          return [change];
        }
        const summary = { path: file, beforeHash: oldEntry?.hash, afterHash: newEntry?.hash, beforeMode: oldEntry?.mode, afterMode: newEntry?.mode, truncated: true };
        const summaryBytes = Buffer.byteLength(JSON.stringify(summary), "utf8");
        if (usedBytes + summaryBytes > MAX_UNTRACKED_REVIEW_BYTES) return [];
        usedBytes += summaryBytes;
        return [summary];
      });
      untrackedDelta = changes.length
        ? `\n\nUntracked content changes since start (12 KB max):\n${JSON.stringify(changes, null, 2)}`
        : "\n\nUntracked files unchanged since start.";
    } catch (error) {
      cleanup();
      return { ok: false, error: `Current untracked file snapshot failed: ${String(error)}` };
    }

    pi.events.emit(REVIEW_EVENT, {
      id,
      cwd: ctx.cwd,
      prompt: `Review implementation of ${relativeToCwd(ctx.cwd, lastPlanPath)} against Git baseline ${flow.baseline}. Initial dirty paths at workflow start (exclude unless changed by this implementation):\n${(flow.initialDirty || "(none)").slice(0, MAX_DIRTY_PATCH_BYTES)}\n\nInitial dirty patches (staged + unstaged, 50 KB max):\n${[flow.initialCachedPatch, flow.initialUnstagedPatch].filter(Boolean).join("\n") || "(none)"}${untrackedDelta}\n\nCompare the current diff against the initial patch above. Report only regressions introduced by this implementation, not pre-existing dirt.`,
      gitRange: `${flow.baseline}...HEAD`,
      requireExactRange: true,
      timeout: REVIEW_INACTIVITY_TIMEOUT_MS,
      signal: controller.signal,
      onProgress: () => resetIdle(),
      accept: () => {
        if (reviewState !== "IDLE") return false;
        reviewState = "ACCEPTED";
        return true;
      },
      respond: (response: any) => {
        if ((reviewState !== "IDLE" && reviewState !== "ACCEPTED") || response?.id !== id) return;
        reviewState = "RESOLVED";
        cleanup();
        if (response?.ok !== true) resolve({ ok: false, error: response?.error ?? "Reviewer failed" });
        else if (!isReviewResult(response.result)) resolve({ ok: false, error: "Reviewer returned malformed result" });
        else resolve({ ok: true, findings: response.result.findings });
      },
    });
    await new Promise<void>(r => queueMicrotask(r));
    if (reviewState === "IDLE") {
      reviewState = "RESOLVED";
      cleanup();
      return { ok: false, error: "pi-review is unavailable" };
    }
    return result;
  }

  async function advanceFlow(ctx: ExtensionContext): Promise<void> {
    if (!flow || !["implement", "fix"].includes(flow.phase)) return;
    // Worktree isolation drives its own loop from the child's response; the
    // host session never carries the marker contract, so a host settle must
    // not advance (or stop) the flow.
    if (flow.execution === "worktree") return;
    const verification = latestAssistantText(ctx);
    flow.verificationSummary = verification.slice(-2_000);
    if (/\[verification:\s*fail\]/i.test(verification) || !/\[verification:\s*pass\]/i.test(verification)) {
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(/\[verification:\s*fail\]/i.test(verification)
        ? "Workflow stopped: verification failed."
        : "Workflow stopped: verification evidence marker missing.", "error");
      return;
    }
    await advanceFlowAfterVerification(ctx);
  }

  /** Post-verification tail of the flow loop: review → fix/done/stoppped.
   *  Shared by host execution (marker from the transcript) and worktree
   *  isolation (marker from the child result). */
  async function advanceFlowAfterVerification(ctx: ExtensionContext): Promise<void> {
    if (!flow) return;
    flow.phase = "review";
    flow.reviewPass++;
    persistState();
    updateFooter(ctx);
    const activeFlow = flow;
    const review = await requestFlowReview(ctx);
    // Recheck — the workflow may have been stopped, rewound, or replaced by a
    // branch switch while we awaited the review (identity guard, as rewindFlow)
    if (!flow || flow !== activeFlow || flow.phase !== "review") return;
    if (!review.ok) {
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(`Workflow stopped: ${review.error}`, "error");
      return;
    }

    const currentFindings = review.findings ?? [];
    const carried = flow.reviewFindings?.filter((finding) => !finding.blocking) ?? [];
    const findings = [...new Map([...carried, ...currentFindings].map((finding) => [`${finding.file}:${finding.line}:${finding.issue}`, finding])).values()];
    const blocking = findings.filter((finding) => finding.blocking);
    flow.reviewFindings = findings;
    flow.blockingFindings = blocking;
    if (blocking.length === 0) {
      flow.phase = "done";
      persistState();
      updateFooter(ctx);
      pi.sendMessage({
        customType: "pi-flow-result",
        content: findings.length === 0
          ? `Workflow complete. Verification recorded; independent review clean on pass ${flow.reviewPass}.`
          : `Workflow complete. Verification recorded; ${findings.length} non-blocking review finding(s) preserved in result details on pass ${flow.reviewPass}.`,
        display: true,
        details: { ...flow, auto: preferences?.autoFlow === true },
      });
      return;
    }
    if (flow.reviewPass >= MAX_REVIEW_PASSES) {
      flow.phase = "stopped";
      persistState();
      updateFooter(ctx);
      ctx.ui.notify(`Workflow stopped after ${MAX_REVIEW_PASSES} review passes.`, "error");
      return;
    }

    flow.phase = "fix";
    persistState();
    updateFooter(ctx);
    if (flow.execution === "worktree") {
      await runIsolatedPhase(ctx, "fix");
      return;
    }
    pi.sendUserMessage(`Independent review found blocking issues:\n${JSON.stringify(blocking, null, 2)}\n\nFix only these evidenced issues to their expected behavior and acceptance criteria, rerun affected checks, and finish with [verification: pass] or [verification: fail].`, { deliverAs: "followUp" });
  }


  async function handlePlanApproval(args: string, ctx: ExtensionCommandContext): Promise<void> {
    if (specGateActive) {
      ctx.ui.notify("/specs gate is active. Run /specs-approve before execution.", "warning");
      return;
    }
    if (!lastPlanPath) {
      ctx.ui.notify("No plan is ready for approval.", "warning");
      return;
    }
    const relativePlan = relativeToCwd(ctx.cwd, lastPlanPath);
    let mode = args.trim().toLowerCase();
    if (!mode) {
      if (!ctx.hasUI) {
        ctx.ui.notify("Usage: /plan-approve current|new|flow", "warning");
        return;
      }
      const currentChoice = "Implement in current session";
      const newChoice = `Clear context and implement · ${formatShortContextUsage(ctx)}`;
      const flowChoice = "Implement, verify, and review · fresh context";
      const stayChoice = "Stay in Plan mode";
      const choice = await ctx.ui.select("Implement this plan?", [currentChoice, newChoice, flowChoice, stayChoice], { blockedKind: "permission" });
      if (!choice || choice === stayChoice) return;
      mode = choice === currentChoice ? "current" : choice === newChoice ? "new" : "flow";
    }
    if (!(["current", "new", "flow"] as string[]).includes(mode)) {
      ctx.ui.notify("Usage: /plan-approve current|new|flow", "warning");
      return;
    }
    if (mode === "current") {
      await beginCurrentSessionExecution(ctx, relativePlan);
      return;
    }
    // Human-approved flows are never blocked, but a concurrent session is worth
    // naming before an autonomous loop starts mutating the shared checkout.
    const conflicts = await checkWorkspaceConflicts(ctx);
    if (conflicts.length > 0) {
      ctx.ui.notify(`Another Pi session may be working in this workspace (${conflicts.map(describeConflict).join("; ")}). Enable pi-plan.flowIsolation \"worktree\" to run isolated.`, "warning");
    }
    await leavePlanMode(ctx, true);
    lastPlanStatus = "approved";
    persistState();
    await beginNewSessionExecution(ctx, mode === "flow");
  }

  // ── Registration ────────────────────────────────────────────


  pi.registerFlag("plan", {
    description:
      "Start in pi-plan read-only planning mode",
    type: "boolean",
    default: false,
  });

  pi.registerTool({
    name: PLAN_TOOL,
    label: "Write Plan",
    description: `Write/replace plan as Markdown under ${DEFAULT_PLAN_DIR}/. Use when plan is ready for review.`,
    promptSnippet: `Write plan to ${DEFAULT_PLAN_DIR}/ as Markdown for user review`,
    promptGuidelines: [
      `Use ${PLAN_TOOL} in plan mode after exploration. No edit/write until plan approved.`,
      `Don't call ${PLAN_TOOL} while blocking questions remain; use ${ASK_USER_QUESTION_TOOL} first.`,
    ],
    parameters: Type.Object({
      title: Type.Optional(
        Type.String({
          description: "Short plan title. Optional: derived from the first '# Heading' in content when omitted.",
        }),
      ),
      content: Type.String({
        description: "Markdown plan content",
      }),
      status: Type.Optional(
        Type.String({
          description: "draft, approved, or executing",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // ponytail: guard against concurrent write_plan calls
      if (writePlanInProgress) throw new Error("write_plan is already in progress, wait for completion before calling again.");
      writePlanInProgress = true;
      try {
      // ponytail: write_plan is available in normal mode too — agent updates plans during execution
      const typedParams = params as WritePlanParams;
      // Title is optional: fall back to the first '# Heading' in content, then "Plan".
      const title = typedParams.title?.trim() || deriveTitle(typedParams.content) || "Plan";

      // ponytail: reuse draft path for refinements, new path for new plans
      let destination: string;
      if (
        lastPlanPath &&
        lastPlanStatus === "draft" &&
        title === lastPlanTitle
      ) {
        // ponytail: compare relative to resolved plan dir (portable, rejects siblings)
        const resolved = path.resolve(ctx.cwd, lastPlanPath);
        if (!isInsidePlansDir(resolved, plansDir, ctx.cwd)) {
          throw new Error(`Plan path is outside the configured plans directory`);
        }
        destination = resolved;
      } else {
        destination = planPath(
          ctx.cwd,
          title,
          plansDir,
        );
      }

      const content = normalizePlanContent(typedParams);
      await withFileMutationQueue(
        destination,
        async () => {
          await mkdir(path.dirname(destination), {
            recursive: true,
          });
          await writeFile(
            destination,
            content,
            "utf8",
          );
        },
      );
      lastPlanPath = destination;
      lastPlanTitle = title;
      lastPlanStatus = isPlanStatus(typedParams.status)
        ? typedParams.status
        : "draft";
      planReadyForReview = true;
      persistState();

      const warning = hasOpenQuestionWarning(content)
        ? ` If the plan contains blocking user-answerable open questions, call ${ASK_USER_QUESTION_TOOL} before requesting approval.`
        : "";
      return {
        content: [
          {
            type: "text",
            text: `Plan written to ${relativeToCwd(ctx.cwd, destination)}. The plan is ready for approval: stop and tell the user — pi-plan will prefill /plan-approve, and the user presses Enter to choose current-session, fresh-session, or reviewed execution. Do not use ${ASK_USER_QUESTION_TOOL} to offer approve/execute options; execution is handled by /plan-approve.${warning}`,
          },
        ],
        details: {
          path: destination,
          title: lastPlanTitle,
          status: lastPlanStatus,
        },
      };
    } finally {
      writePlanInProgress = false;
    }
  },
  });

  function buildAskQuestionSchema() {
    return Type.Object({
      question: Type.String({
        description: "Question to ask the user",
      }),
      options: Type.Array(
        Type.Object({
          label: Type.String({
            description: "Option label",
          }),
          description: Type.Optional(
            Type.String({
              description:
                "Optional explanation",
            }),
          ),
        }),
        {
          description:
            "Options to choose from (2-4 required)",
          minItems: 2,
          maxItems: 4,
        },
      ),
      recommended: Type.Optional(
        Type.String({
          description:
            "Label of the recommended option (must match one option label). It is shown with a ★ marker.",
        }),
      ),
      allowOther: Type.Optional(
        Type.Boolean({
          description:
            "Allow free-form user answer; default true",
        }),
      ),
    });
  }

  /**
   * Validate ask_user_question params. Throws on invalid input.
   * Returns resolved options + recommendedIndex (0 if recommended absent).
   */
  function validateQuestionParams(typedParams: PlanQuestionParams): {
    options: PlanQuestionOption[];
    recommendedIndex: number | null;
  } {
    const options = typedParams.options ?? [];
    // ponytail: runtime validation since TypeBox minItems can't check blank/duplicate
    const labels = options.map((o) => o.label.trim());
    if (labels.some((l) => !l)) {
      throw new Error("Each option must have a non-blank label.");
    }
    if (new Set(labels).size !== labels.length) {
      throw new Error("Option labels must be unique.");
    }
    if (
      labels.some(
        (l) =>
          l.toLowerCase() === "other" ||
          l.toLowerCase().startsWith("other "),
      )
    ) {
      throw new Error(
        'Option labels cannot conflict with the "Other" label.',
      );
    }

    let recommendedIndex: number | null = null;
    if (typedParams.recommended) {
      const recTrim = typedParams.recommended.trim();
      const matchIdx = labels.findIndex(
        (l) => l.toLowerCase() === recTrim.toLowerCase(),
      );
      if (matchIdx === -1) {
        throw new Error(
          "recommended must match one of the option labels.",
        );
      }
      recommendedIndex = matchIdx;
    }
    return { options, recommendedIndex };
  }

  /**
   * Shared execute for ask_user_question. Uses the built-in ctx.ui.select list
   * dialog with the recommended option marked ★. "Other / type my answer"
   * opens a simple editor.
   */
  // ponytail: typed helper avoids `as const` on every content block
  const textBlock = (text: string) => ({ type: "text" as const, text });

  // ctx.ui.select is not reentrant — the TUI has a single modal dialog slot.
  // Two ask_user_question calls in one assistant turn (parallel tool calls)
  // race for it and both stall. Serialize through a promise chain: the second
  // call waits for the first to settle, then opens its own dialog.
  let askQuestionQueue: Promise<unknown> = Promise.resolve();

  async function executeAskQuestion(
    _toolCallId: string,
    params: unknown,
    _signal: unknown,
    _onUpdate: unknown,
    ctx: ExtensionContext,
  ) {
    const typedParams = params as PlanQuestionParams;
    const { options, recommendedIndex } = validateQuestionParams(typedParams);

    if (!ctx.hasUI) {
      return {
        content: [textBlock("UI is not available. Ask this question directly in chat and wait for the user's answer.")],
        details: {
          question: typedParams.question,
          options,
          answer: null,
          wasCustom: false,
          cancelled: false,
        },
      };
    }

    const allowOther = typedParams.allowOther !== false;
    // Build the display list; recommended option gets a ★ marker.
    const displayLabels = options.map((option, i) => {
      const star = recommendedIndex !== null && i === recommendedIndex && options.length > 1 ? "★ " : "";
      return option.description ? `${star}${option.label} — ${option.description}` : `${star}${option.label}`;
    });
    const otherLabel = "Other / type my answer";
    const choice = await ctx.ui.select(
      typedParams.question,
      allowOther ? [...displayLabels, otherLabel] : displayLabels,
      { blockedKind: "question" },
    );
    if (!choice) {
      return {
        content: [textBlock("User cancelled the question.")],
        details: {
          question: typedParams.question,
          options,
          answer: null,
          cancelled: true,
          wasCustom: false,
        },
      };
    }

    if (choice === otherLabel) {
      const answer = (await ctx.ui.editor("Your answer", ""))?.trim();
      if (!answer) {
        return {
          content: [textBlock("User cancelled the question.")],
          details: {
            question: typedParams.question,
            options,
            answer: null,
            cancelled: true,
            wasCustom: false,
          },
        };
      }
      return {
        content: [textBlock(`User wrote: ${answer}`)],
        details: {
          question: typedParams.question,
          options,
          answer,
          wasCustom: true,
          cancelled: false,
        },
      };
    }

    const selectedIndex = displayLabels.indexOf(choice);
    const selected = options[selectedIndex];
    const answer = selected?.label ?? choice;
    return {
      content: [textBlock(`User selected: ${answer}`)],
      details: {
        question: typedParams.question,
        options,
        answer,
        selectedIndex, // 0-based, matches options array + recommendedIndex
        wasCustom: false,
        cancelled: false,
      },
    };
  }

  const askQuestionGuidelines = [
    "Use only when repo research leaves a consequential ambiguity.",
    "Prefer 2-4 concrete options. Use short labels.",
    "Don't ask what's discoverable from repo.",
    "Respect user's stated preference.",
    "Provide a recommended option when one choice is clearly preferable.",
    "Never issue multiple ask_user_question calls in the same turn — ask one question, await the answer, then decide.",
  ];

  /** Serialized ask_user_question: second concurrent call waits for the first's
   *  dialog to close (single modal slot), then shows its own. */
  function executeAskQuestionQueued(
    toolCallId: string,
    params: unknown,
    signal: unknown,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ) {
    const run = () => executeAskQuestion(toolCallId, params, signal, onUpdate, ctx);
    const result = askQuestionQueue.then(run, run); // run regardless of a prior failure
    askQuestionQueue = result.catch(() => {}); // keep the chain alive on rejection
    return result;
  }

  pi.registerTool({
    name: ASK_USER_QUESTION_TOOL,
    label: "Ask User Question",
    description:
      "Ask user a clarifying question with selectable options, a recommended default, and optional free-form input. Works in any mode.",
    promptSnippet:
      "Ask user a clarifying question with 2-4 options and a recommended default; works in any mode",
    promptGuidelines: askQuestionGuidelines,
    parameters: buildAskQuestionSchema(),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      return executeAskQuestionQueued(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  pi.registerCommand("plan", {
    description: "Toggle pi-plan mode",
    handler: async (args, ctx) =>
      handlePlanCommand(args, ctx),
  });

  pi.registerCommand("plan-approve", {
    description: "Approve the current plan for current, fresh, or reviewed execution",
    getArgumentCompletions: (prefix) => {
      const items = ["current", "new", "flow"]
        .filter((k) => k.startsWith(prefix.trim().toLowerCase()))
        .map((k) => ({ value: k, label: k }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => handlePlanApproval(args, ctx),
  });

  const goalAccessors: GoalAccessors = {
    getModel: () => preferences?.goalModel,
    setModel: async (model) => {
      if (!preferences) throw new Error("Goal preferences are unavailable.");
      const previous = preferences.goalModel;
      preferences.goalModel = model;
      try {
        await savePreferences(preferences);
      } catch (error) {
        preferences.goalModel = previous;
        throw error;
      }
    },
    getGoal: () => goal,
    commit: (ctx, next) => { goal = next ?? undefined; persistState(); updateFooter(ctx); },
    isPlanMode: () => planModeEnabled,
    isFlowActive,
    loadConfig: async (ctx) => {
      const config = await loadUtilityConfig(ctx);
      return { model: config.goal.model, maxTurns: config.goal.maxTurns ?? DEFAULT_GOAL_MAX_TURNS };
    },
    sendUserMessage: (content, options) => pi.sendUserMessage(content, options),
    sendMessage: (message) => pi.sendMessage(message),
    appendUsage: (record) => {
      if (typeof pi.appendUsage !== "function") return;
      try { pi.appendUsage(record); } catch { /* best-effort usage reporting */ }
    },
  };
  registerGoal(pi, goalAccessors);
  registerBtw(pi);
  registerSpecs(pi, activateSpecGate, approveSpecGate);
  registerDoctor(pi, () => {
    if (!preferences) return "unset";
    return `plan=${preferences.planModel ?? "-"} · thinking=${preferences.planThinking ?? "-"} · fallback=${preferences.fallbackModels?.length ? preferences.fallbackModels.join("→") : "-"}`;
  });

  registerHandoff(pi, {
    getPlanContext: (cwd) => {
      const lines: string[] = [];
      if (lastPlanPath) lines.push(`- plan: ${lastPlanTitle ?? "Plan"} (${lastPlanStatus ?? "draft"}) — ${relativeToCwd(cwd, lastPlanPath)}`);
      if (flow && !["done", "stopped"].includes(flow.phase)) lines.push(`- workflow: ${flow.phase}, review pass ${flow.reviewPass}`);
      return lines.join("\n");
    },
  });

  pi.registerCommand("rewind", {
    description: "Stash current work and restore the active workflow baseline",
    handler: async (_args, ctx) => rewind(ctx),
  });

  pi.registerCommand(PLAN_EXECUTE_COMMAND, {
    description: "Backward-compatible fresh plan execution command",
    handler: async (args, ctx) => {
      if (specGateActive) return ctx.ui.notify("/specs gate is active. Run /specs-approve before execution.", "warning");
      if (!lastPlanPath) {
        ctx.ui.notify("No plan is ready for execution.", "warning");
        return;
      }
      const mode = args.trim();
      if (mode !== "new" && mode !== "flow") {
        ctx.ui.notify(`Usage: /${PLAN_EXECUTE_COMMAND} new|flow`, "warning");
        return;
      }
      await beginNewSessionExecution(ctx, mode === "flow");
    },
  });

  pi.registerCommand("plan-auto", {
    description: "Arm autonomous flow and enter plan mode: /plan-auto [on|off|status] — then ask for the task",
    getArgumentCompletions: (prefix) => {
      const q = prefix.trim().toLowerCase();
      const items = ["on", "off", "status"]
        .filter((k) => k.startsWith(q))
        .map((k) => ({ value: k, label: k }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      if (!preferences) preferences = { version: 3 };
      const arg = args.trim().toLowerCase();
      if (arg && arg !== "on" && arg !== "off" && arg !== "status") {
        ctx.ui.notify("Usage: /plan-auto [on|off|status]", "warning");
        return;
      }
      const enabled = preferences.autoFlow === true;
      if (arg === "status") {
        ctx.ui.notify(
          `auto-flow: ${enabled ? "on" : "off"} · guard: ${preferences.workspaceGuard ?? "block"} · isolation: ${preferences.flowIsolation ?? "off"}`,
          "info",
        );
        return;
      }
      const next = arg === "off" ? false : true; // bare /plan-auto arms (and enters plan mode)
      const previous = preferences.autoFlow;
      preferences.autoFlow = next;
      try {
        await savePreferences(preferences);
      } catch (error) {
        preferences.autoFlow = previous;
        ctx.ui.notify(`Could not save auto-flow setting: ${String(error)}`, "error");
        return;
      }
      updateFooter(ctx);
      // Bare /plan-auto is the practical entry point: arm + enter plan mode in
      // one step so the next user message is planned and executed unattended.
      if (!arg && next && !planModeEnabled && !isFlowActive()) {
        await enterPlanMode(ctx);
        ctx.ui.notify(
          "Autonomous flow armed. Describe the task — the plan is approved and executed without a keypress.",
          "info",
        );
        return;
      }
      // Arming while a plan is already written: start immediately, still gated
      // by the workspace guard. (A written plan may still be awaiting the
      // approval prefill in plan mode, or plan mode may already be left.)
      if (next && lastPlanPath && !isFlowActive()) {
        lastPlanStatus = "approved";
        persistState();
        if (!(await workspaceGuardAllows(ctx))) return;
        clearApprovalPrefill(ctx);
        pi.sendUserMessage("/plan-approve flow", { expandPromptTemplates: true });
        ctx.ui.notify("Automatic flow armed and started.", "info");
        return;
      }
      ctx.ui.notify(
        next
          ? "Automatic flow armed: the next written plan executes and loops without a keypress."
          : "Automatic flow disarmed.",
        "info",
      );
    },
  });

  pi.registerCommand("flow", {
    description: "Show or stop the active plan workflow",
    handler: async (args, ctx) => {
      const command = args.trim() || "status";
      if (command === "stop" && flow && !["done", "stopped"].includes(flow.phase)) {
        // abort listener resolves the pending review and cleans up its timer/controller
        flowController?.abort();
        isolationController?.abort();
        flow.phase = "stopped";
        persistState();
        updateFooter(ctx);
        ctx.ui.notify("Workflow stopped.", "info");
        return;
      }
      if (command !== "status") return ctx.ui.notify("Usage: /flow status|stop", "warning");
      ctx.ui.notify(flow ? `flow: ${flow.phase} · review ${flow.reviewPass}/${MAX_REVIEW_PASSES} · ${flow.execution ?? "host"}${preferences?.autoFlow ? " · auto" : ""}` : "No workflow state.", "info");
    },
  });

  pi.registerCommand("plan-fallback", {
    description: "View, set, or clear the fallback model chain (tried on overload/rate-limit)",
    getArgumentCompletions: (prefix) => {
      // No trim before the set-head check — "set " (typing the separator) must
      // enter model mode, not fall back to keyword matching.
      const setHead = /^set\s+(.*)$/i.exec(prefix);
      if (setHead) {
        // Head = "set " + every complete token; only the last (incomplete)
        // token is replaced by the completion, so already-picked chain refs
        // survive ("set m1 " → "set m1 m2").
        const tokens = (setHead[1] ?? "").split(/\s+/);
        const typed = (tokens.pop() ?? "").toLowerCase();
        const head = `set ${tokens.length > 0 ? tokens.join(" ") + " " : ""}`;
        const refs = (lastCtx?.modelRegistry.getAvailable().map((m) => `${m.provider}/${m.id}`) ?? []);
        const items = refs
          .filter((ref) => ref.toLowerCase().includes(typed))
          .map((ref) => ({ value: `${head}${ref}`, label: ref, description: "fallback model" }));
        return items.length > 0 ? items : null;
      }
      const q = prefix.trim().toLowerCase();
      const items = ["set", "clear"]
        .filter((k) => k.startsWith(q))
        .map((k) => ({ value: k, label: k }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      if (!preferences) return;
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify(
          preferences.fallbackModels?.length
            ? `fallback: ${preferences.fallbackModels.join(" → ")} (idx ${fallbackIndex})`
            : "No fallback models configured. Usage: /plan-fallback set <provider/model> [<provider/model> ...]",
          "info",
        );
        return;
      }
      if (trimmed === "clear") {
        const previousModels = preferences.fallbackModels;
        const previousIndex = fallbackIndex;
        preferences.fallbackModels = undefined;
        fallbackIndex = 0;
        try {
          await savePreferences(preferences);
        } catch (error) {
          preferences.fallbackModels = previousModels;
          fallbackIndex = previousIndex;
          ctx.ui.notify(`Could not save fallback setting: ${String(error)}`, "error");
          return;
        }
        ctx.ui.notify("Fallback model chain cleared.", "info");
        return;
      }
      const setMatch = /^set\s+(.+)$/i.exec(trimmed);
      if (!setMatch) {
        ctx.ui.notify("Usage: /plan-fallback [set <provider/model> ...] | clear", "warning");
        return;
      }
      const refs = setMatch[1].trim().split(/\s+/).filter(Boolean);
      if (refs.length === 0) {
        ctx.ui.notify("Usage: /plan-fallback set <provider/model> [<provider/model> ...]", "warning");
        return;
      }
      const invalid = refs.filter((ref) => !parseModel(ref));
      if (invalid.length) {
        ctx.ui.notify(`Invalid model ref(s): ${invalid.join(", ")} (expected provider/id)`, "warning");
        return;
      }
      const previousModels = preferences.fallbackModels;
      const previousIndex = fallbackIndex;
      preferences.fallbackModels = refs;
      fallbackIndex = 0;
      try {
        await savePreferences(preferences);
      } catch (error) {
        preferences.fallbackModels = previousModels;
        fallbackIndex = previousIndex;
        ctx.ui.notify(`Could not save fallback setting: ${String(error)}`, "error");
        return;
      }
      ctx.ui.notify(`Fallback chain set: ${refs.join(" → ")}`, "info");
    },
  });

  // ── Plan model / thinking (global, plan mode only) ──

  /** Resolve a user-typed model input against available models: exact
   *  `provider/id` or unique bare id first, then a substring match — unique
   *  hit wins, ambiguity is an error listing candidates. */
  function resolveModelInput(ctx: ExtensionContext, input: string): { ref: string; model: Model } | { error: string } {
    const available = ctx.modelRegistry.getAvailable();
    const exact = exactModel(available, input);
    if (exact) return { ref: modelRef(exact), model: exact };
    const needle = input.trim().toLowerCase();
    const matches = available.filter((m) => modelRef(m).toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle));
    if (matches.length === 1) return { ref: modelRef(matches[0]), model: matches[0] };
    if (matches.length === 0) return { error: `No model matching "${input}".` };
    const shown = matches.slice(0, 5).map(modelRef).join(", ");
    return { error: `Ambiguous "${input}": ${shown}${matches.length > 5 ? `, +${matches.length - 5} more` : ""}` };
  }

  /** Set the global plan-mode model. Applies immediately while plan mode is
   *  active; normal mode is never touched (it follows stock Pi). */
  async function setPlanModel(ref: string, ctx: ExtensionContext): Promise<void> {
    if (!preferences) return;
    const resolved = resolveModelInput(ctx, ref);
    if ("error" in resolved) return ctx.ui.notify(resolved.error, "warning");
    preferences.planModel = resolved.ref;
    planModelRetries = 0;
    await persistPreferences();
    if (!planModeEnabled) {
      ctx.ui.notify(`Plan model set: ${resolved.ref} (applies in plan mode)`, "info");
      persistState();
      return;
    }
    await applyPlanModeConfig(ctx);
    if (preferences.planThinking && pi.getThinkingLevel() !== preferences.planThinking) {
      ctx.ui.notify(`Plan thinking: ${preferences.planThinking}`, "info");
    }
    updateFooter(ctx);
    persistState();
  }

  pi.registerCommand("plan-model", {
    description: "Set the plan-mode model (global); normal mode follows Pi's own /model",
    getArgumentCompletions: (prefix) => {
      const q = prefix.trim().toLowerCase();
      const kwItems = ["clear"]
        .filter((k) => k.startsWith(q))
        .map((k) => ({ value: k, label: k }));
      const models = lastCtx?.modelRegistry.getAvailable() ?? [];
      const matches = q ? fuzzyFilter(models, q, modelSearchText) : models;
      const modelItems = matches.map((m) => ({ value: modelRef(m), label: m.id, description: m.provider }));
      const items = [...kwItems, ...modelItems];
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      if (!preferences) return;
      const trimmed = args.trim();
      if (trimmed.toLowerCase() === "clear") {
        if (preferences.planModel) {
          // Restore the pre-plan model while the old plan model is still known
          // (restore compares against it) — but keep the pre-plan snapshot for
          // the eventual mode leave, since plan thinking may still be set.
          if (planModeEnabled) await restorePrePlan(ctx, false);
          preferences.planModel = undefined;
          await persistPreferences();
          updateFooter(ctx);
          persistState();
          ctx.ui.notify("Plan model cleared — plan mode follows your active model.", "info");
        } else {
          ctx.ui.notify("No plan model configured.", "info");
        }
        return;
      }
      if (!trimmed) {
        if (ctx.mode !== "tui") {
          ctx.ui.notify(`plan=${preferences.planModel ?? "-"} · thinking=${preferences.planThinking ?? "-"} (active: ${currentModelRef(ctx) ?? "-"})`, "info");
          return;
        }
        try {
          const picked = await chooseModel(ctx, preferences.planModel);
          if (picked) await setPlanModel(picked, ctx);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Model picker failed: ${message} — use /plan-model <provider/model>.`, "warning");
        }
        return;
      }
      // Late-loading providers (e.g. 9router) may not have announced models yet.
      try { await ctx.modelRegistry.refresh(); } catch { /* use cached models */ }
      await setPlanModel(trimmed, ctx);
    },
  });

  pi.registerCommand("plan-thinking", {
    description: "Set the plan-mode thinking level (global); normal mode follows Pi's own /thinking",
    getArgumentCompletions: (prefix) => {
      const items = [...THINKING_LEVELS, "clear"].filter((k) => k.startsWith(prefix.trim().toLowerCase())).map((k) => ({ value: k, label: k }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      if (!preferences) return;
      const trimmed = args.trim();
      if (trimmed.toLowerCase() === "clear") {
        if (preferences.planThinking) {
          preferences.planThinking = undefined;
          await persistPreferences();
          ctx.ui.notify("Plan thinking level cleared — plan mode keeps the active level.", "info");
        } else {
          ctx.ui.notify("No plan thinking level configured.", "info");
        }
        return;
      }
      if (!trimmed) {
        ctx.ui.notify(`plan model=${preferences.planModel ?? "-"} · plan thinking=${preferences.planThinking ?? "-"} · active=${pi.getThinkingLevel()}`, "info");
        return;
      }
      if (!isThinkingLevel(trimmed)) {
        ctx.ui.notify(`Invalid thinking level: ${trimmed}. Levels: ${THINKING_LEVELS.join(", ")}.`, "warning");
        return;
      }
      preferences.planThinking = trimmed;
      await persistPreferences();
      if (planModeEnabled) applyThinking(trimmed);
      updateFooter(ctx);
      persistState();
      ctx.ui.notify(`Plan thinking level set: ${trimmed}${planModeEnabled ? "" : " (applies in plan mode)"}`, "info");
    },
  });

  pi.registerShortcut("ctrl+alt+p", {
    description: "Toggle pi-plan mode",
    handler: async (ctx) => {
      if (planModeEnabled) {
        if (specGateActive) return ctx.ui.notify("/specs gate is active. Run /specs-approve before leaving plan mode.", "warning");
        await leavePlanMode(ctx);
      } else await enterPlanMode(ctx);
    },
  });

  // ── Events ──────────────────────────────────────────────────

  pi.on("session_start", async (event, ctx) => {
    // Session approvals don't survive session replacement (pi reuses the
    // extension process) — same clearing discipline as the sibling packages.
    clearPlanSessionAllows();
    lastCtx = ctx;
    void probeDiffDrivers(ctx.cwd); // best-effort: textconv-aware bash gating
    preferences = await loadPreferences();
    const cfg = await loadUtilityConfig(ctx);
    plansDir = cfg.plansDir ?? DEFAULT_PLAN_DIR;
    if (!preferences) preferences = { version: 3 };

    // Workspace lease: lets a sibling session detect this one before starting
    // an autonomous flow. Best effort — never breaks a session.
    leaseOwnSessionFile = ctx.sessionManager?.getSessionFile?.();
    void writeLease({ pid: process.pid, cwd: ctx.cwd, sessionFile: leaseOwnSessionFile, startedAt: Date.now() }, getAgentDir());

    // ponytail: restore state from current branch (shared with session_tree)
    restoreStateFromBranch(ctx);

    // Goal loop counters reset on resume (per Claude Code /goal semantics)
    if (goal?.active) { goal = { ...goal, turns: 0, startedAt: Date.now() }; persistState(); }

    // ponytail: ensure write_plan + ask_user_question are always visible — covers --plan and normal-mode starts
    const active = pi.getActiveTools();
    const additions = [PLAN_TOOL, ASK_USER_QUESTION_TOOL].filter((t) => !active.includes(t));
    if (additions.length) pi.setActiveTools([...active, ...additions]);

    // ponytail: skip plan mode re-entry during execution handoff
    if (
      event.reason === "startup" &&
      pi.getFlag("plan") === true &&
      !executionHandoff
    ) {
      planModeEnabled = true;
    }
    // Entering plan mode at startup (--plan): snapshot the pre-plan model and
    // apply the global plan config. A --model CLI flag also survives, because
    // the snapshot happens before the plan model is applied. Normal-mode
    // starts stay fully stock Pi (session /model, Ctrl+S default).
    if (planModeEnabled) {
      enablePlanTools();
      await applyPlanModeConfig(ctx);
    }
    updateFooter(ctx);
    clearPlanWidget(ctx);
    installRewindShortcut(ctx);
  });

  pi.on("session_shutdown", async () => {
    if (modelRetryTimer) { clearTimeout(modelRetryTimer); modelRetryTimer = undefined; }
    pendingModelApply = false;
    flowController?.abort();
    flowController = undefined;
    if (reviewTimer) { clearTimeout(reviewTimer); reviewTimer = undefined; }
    isolationController?.abort();
    isolationController = undefined;
    await removeLease(process.pid, getAgentDir());
  });

  /** Workspace collision check for autonomous flows. Returns the conflicts
   *  (empty = clear). `enabled` gates on the policy preference. */
  async function checkWorkspaceConflicts(ctx: ExtensionContext): Promise<WorkspaceConflict[]> {
    const policy = preferences?.workspaceGuard ?? "block";
    if (policy === "off") return [];
    try {
      return await detectWorkspaceConflict(ctx.cwd, process.pid, leaseOwnSessionFile, { agentDir: getAgentDir() });
    } catch {
      return []; // detection failure must not block a run (advisory signal)
    }
  }

  /** Guard result for the autonomous path: true = proceed. Blocks (default)
   *  or warns per policy; never blocks human-approved flows. */
  async function workspaceGuardAllows(ctx: ExtensionContext): Promise<boolean> {
    const conflicts = await checkWorkspaceConflicts(ctx);
    if (conflicts.length === 0) return true;
    const who = conflicts.map(describeConflict).join("; ");
    // Isolation is the escape hatch: implement/fix run in a worktree child, so
    // a concurrent session cannot race the shared checkout.
    if (flowIsolationEnabled()) {
      ctx.ui.notify(`Workspace conflict detected (${who}) — running isolated in a git worktree.`, "info");
      return true;
    }
    const policy = preferences?.workspaceGuard ?? "block";
    if (policy === "block") {
      ctx.ui.notify(
        `Automatic flow blocked: another Pi session is active in this workspace (${who}). Close it, set pi-plan.workspaceGuard to "warn", or enable pi-plan.flowIsolation \"worktree\" to run isolated.`,
        "error",
      );
      return false;
    }
    ctx.ui.notify(`Automatic flow continuing with a workspace conflict (${who}).`, "warning");
    return true;
  }

  pi.on("model_select", async (event, ctx) => {
    lastCtx = ctx;
    if (applyingStoredModel || event.source === "restore") return;
    // Only genuine user-initiated selections matter (built-in /model, Ctrl+P).
    if (event.source !== "set" && event.source !== "cycle") return;
    // Plan model is config: only /plan-model changes it globally. A model picked
    // while planning is session-temporary and restored when plan mode is left.
    updateFooter(ctx);
  });

  /**
   * Fallback-model chain: when the active model hits a provider overload /
   * rate-limit error, switch to the next configured fallback. Pi's own retry
   * loop (on by default) then continues the SAME turn against the new model,
   * so no explicit re-submission is needed — the retry continuation rides the
   * switch. On a later success, the primary model is restored.
   *
   * ponytail: switch threshold default 1 (switch on first overload). Config
   * knob if transient blips become a problem — see /plan-fallback.
   */
  pi.on("message_end", async (event, ctx) => {
    if (!preferences?.fallbackModels?.length) return;
    if (event.message?.role !== "assistant") return;

    if (isOverloadError(event.message)) {
      if (fallbackIndex < preferences.fallbackModels.length) {
        // Remember the pre-fallback model once so success can restore it.
        if (!primaryModelRef && ctx.model) primaryModelRef = `${ctx.model.provider}/${ctx.model.id}`;
        // Try fallbacks from the current index, skipping models absent from
        // the registry, until one resolves or the chain is exhausted.
        while (fallbackIndex < preferences.fallbackModels.length) {
          const target = preferences.fallbackModels[fallbackIndex];
          const parsed = parseModel(target);
          const fallback = parsed ? ctx.modelRegistry.find(parsed.provider, parsed.id) : undefined;
          fallbackIndex++;
          if (!fallback) {
            ctx.ui.notify(`Fallback model not found in registry: ${target} — skipping.`, "warning");
            continue;
          }
          // Guard so model_select (if pi emits it for setModel) doesn't record
          // the fallback as the user's per-mode pick (same guard as applyModeModel).
          applyingStoredModel = true;
          let ok: boolean;
          try {
            ok = await pi.setModel(fallback);
          } finally {
            applyingStoredModel = false;
          }
          ctx.ui.notify(
            ok
              ? `Overloaded — switching to fallback: ${target}`
              : `Overloaded, but no API key for fallback ${target}`,
            ok ? "info" : "warning",
          );
          break; // resolved (or attempted) this fallback; stop scanning
        }
      }
    } else if (event.message.stopReason !== "error") {
      // Success (or non-overload terminal state): back to the primary model.
      const wasOnFallback = fallbackIndex > 0 || primaryModelRef !== undefined;
      fallbackIndex = 0;
      if (wasOnFallback && primaryModelRef) {
        const primary = parseModel(primaryModelRef);
        const primaryModel = primary ? ctx.modelRegistry.find(primary.provider, primary.id) : undefined;
        if (primaryModel) {
          applyingStoredModel = true;
          let ok: boolean;
          try {
            ok = await pi.setModel(primaryModel);
          } finally {
            applyingStoredModel = false;
          }
          if (ok) {
            ctx.ui.notify(`Restored primary model: ${primaryModelRef}`, "info");
            primaryModelRef = undefined;
          } else {
            ctx.ui.notify(`Could not restore primary model ${primaryModelRef} — no API key. Staying on fallback.`, "warning");
          }
        } else {
          // Keep the reference so the next fresh turn (before_agent_start) can
          // retry the restore; tell the user they're still on the fallback.
          ctx.ui.notify(`Could not restore primary model ${primaryModelRef} — not in registry. Staying on fallback.`, "warning");
        }
      } else {
        primaryModelRef = undefined;
      }
    }
  });

  // Cross-extension signal: a late-loading provider (pi-router) has
  // finished registering its models. If we deferred a plan-model apply
  // because the model wasn't in the registry yet, retry immediately.
  pi.events.on("router:models-loaded", () => {
    if (pendingModelApply && lastCtx) {
      pendingModelApply = false;
      if (modelRetryTimer) { clearTimeout(modelRetryTimer); modelRetryTimer = undefined; }
      planModelRetries = 0; // providers reloaded — give the lookup fresh chances
      void applyPlanModeConfig(lastCtx);
    }
  });

  pi.on("session_tree", async (_event, ctx) => {
    const previousToolsBeforePlan = toolsBeforePlan;
    const wasPlan = planModeEnabled;
    // Captured before the branch restore resets them: switching away from a
    // plan-mode branch must still restore the pre-plan model/thinking.
    const preModel = prePlanModel;
    const preThinking = prePlanThinking;
    restoreStateFromBranch(ctx);
    // ponytail: branch switch discards any in-flight review — abort its
    // controller and clear the pending timer so the previous branch's review
    // can't resolve or time out into this branch's restored flow (mirror of
    // the enterPlanMode re-entry discard).
    flowController?.abort();
    flowController = undefined;
    isolationController?.abort();
    isolationController = undefined;
    if (reviewTimer) clearTimeout(reviewTimer);
    reviewTimer = undefined;
    // Session-scoped approvals were granted in the previous branch's plan
    // session — the restored branch must not inherit them.
    clearPlanSessionAllows();
    if (planModeEnabled) {
      toolsBeforePlan ??= previousToolsBeforePlan ?? pi.getActiveTools();
      enablePlanTools();
      await applyPlanModeConfig(ctx);
    } else {
      if (previousToolsBeforePlan) pi.setActiveTools(previousToolsBeforePlan);
      toolsBeforePlan = undefined;
      if (wasPlan) {
        prePlanModel = preModel;
        prePlanThinking = preThinking;
        await restorePrePlan(ctx);
      }
    }
    updateFooter(ctx);
    persistState();
  });

  pi.on("message_start", async (event, ctx) => {
    if (planModeEnabled) return;
    // The user message is persisted on its message_end, which fires before the
    // assistant message_start. turn_start fires too early (leaf is still the
    // prior assistant), so capture here, where the user leaf is in the tree
    // and the agent has not yet edited any files.
    if (event.message?.role !== "assistant") return;
    const entry = ctx.sessionManager.getLeafEntry();
    if (entry?.type !== "message" || entry.message.role !== "user" || checkpoints(ctx).some((checkpoint) => checkpoint.promptEntryId === entry.id)) return;
    const prompt = typeof entry.message.content === "string"
      ? entry.message.content
      : entry.message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
    try {
      const checkpoint = await captureRewindCheckpoint(ctx.cwd, entry.id, prompt, ctx.sessionManager.getSessionId());
      pi.appendEntry(REWIND_CHECKPOINT_TYPE, checkpoint);
    } catch (error) {
      ctx.ui.notify(`Rewind checkpoint skipped: ${String(error)}`, "warning");
    }
  });

  pi.on("thinking_level_select", async (event, ctx) => {
    if (applyingStoredThinking) return;
    if (!isThinkingLevel(event.level)) return;
    // Plan thinking is config: only /plan-thinking changes it globally. A level
    // change here (built-in /thinking, model-switch clamp) is session-temporary
    // and restored when plan mode is left — never persisted over the config.
    updateFooter(ctx);
  });

  pi.on("message_end", (event) => {
    const msg = event.message;
    if (msg?.role === "user" && typeof msg.content === "string") lastUserAsk = msg.content.slice(0, 4000);
  });

  /**
   * Tool gating in plan mode:
   *   - Blocked tools → deny with error
   *   - Bash (write commands) → hard-blocked (no file mutations via bash)
   *   - Bash (strict read commands) → auto-allowed
   *   - Bash (unknown executables) → require confirmation
   *   - Baseline tools NOT on the known-read list → require confirmation
   *   - Unknown tools (outside baseline) → require confirmation
   *   - Known-read tools → auto-allowed
   */
  pi.on("tool_call", async (event, ctx) => {
    if (!planModeEnabled) return;
    if (specGateActive && !READ_ONLY_TOOLS.has(event.toolName) && event.toolName !== ASK_USER_QUESTION_TOOL && event.toolName !== PLAN_TOOL) {
      // The specs gate is a WRITE gate (per README): bash still classifies — reads
      // run (spec refinement needs repo access), writes block until /specs-approve,
      // confirm-tier keeps the normal prompt below.
      if (isToolCallEventType("bash", event)) {
        const disposition = classifyCommand(event.input.command || "");
        if (disposition === "read") return;
        if (disposition === "write") {
          return { block: true, reason: "pi-plan: /specs gate is active. Run /specs-approve before workspace writes." };
        }
      } else {
        return { block: true, reason: "pi-plan: /specs gate is active. Run /specs-approve before workspace writes." };
      }
    }

    // ponytail: hard-blocked mutators never available
    if (BLOCKED_TOOLS.has(event.toolName)) {
      return {
        block: true,
        reason: `pi-plan: ${event.toolName} is not available in plan mode. Use ${PLAN_TOOL} to write the plan file.`,
      };
    }

    // ask_user_question is always allowed — read-only, no mutate.
    if (event.toolName === ASK_USER_QUESTION_TOOL) return;

    if (isToolCallEventType("bash", event)) {
      const disposition = classifyCommand(event.input.command || "");
      if (disposition === "read") return;
      // ponytail: block explicit writers outright — confirmation doesn't override read-only plan mode
      if (disposition === "write") {
        return {
          block: true,
          reason: `pi-plan: writing to the filesystem is not allowed in plan mode. "${event.input.command}" may modify files. Exit plan mode to run this command, or use ${PLAN_TOOL} to add file content to the plan.`,
        };
      }
      if (!ctx.hasUI) return { block: true, reason: `pi-plan: this command requires confirmation but UI is not available.\nCommand: ${event.input.command}` };
      const clip = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
      const rawCommand = (event.input.command || "").trim();
      const firstToken = rawCommand.split(/\s+/)[0] || "bash";
      // Interpreters/wrappers run arbitrary payloads — a first-token key would
      // blanket-allow ANY later script, so those key on the full command.
      const INTERPRETER_TOKENS = new Set(["node", "npx", "python", "python3", "bash", "sh", "zsh", "deno", "bun", "make", "cargo", "go", "ruby", "perl", "awk", "eval"]);
      const allowKey = INTERPRETER_TOKENS.has(firstToken) ? `bash-cmd:${rawCommand}` : `bash:${firstToken}`;
      if (planSessionAllows.has(allowKey)) return;
      // Jev plan gate (opt-in, default off): ask whether this confirm-tier
      // command is read-only + needed for planning. It may only REDUCE prompts
      // — a confident yes auto-allows in enforce mode; every other outcome
      // (disabled, risky, low score, error) falls through to the prompt below.
      // Unreachable for write-disposition commands (hard-blocked above), so it
      // can never unlock a write; headless sessions were already blocked above.
      const verdict = await planGateVerdict({ signal: ctx.signal }, rawCommand, ctx.cwd, lastUserAsk || undefined);
      if (verdict.allow) {
        try { ctx.ui.notify(`pi-plan: auto-allowed by Jev plan gate: ${clip(rawCommand)}`, "info"); } catch { /* non-tui */ }
        return;
      }
      const rememberNote = INTERPRETER_TOKENS.has(firstToken)
        ? `"Allow for this session" remembers only this exact command until plan mode toggles.`
        : `"Allow for this session" remembers \`${clip(firstToken)}\` commands until plan mode toggles.`;
      const reason = await planApprovalPrompt(
        ctx,
        `Allow command with possible side effects in plan mode?`,
        `This command may execute repository-controlled code or modify files.\n\nCommand: ${clip(event.input.command || "")}\n\n${rememberNote}`,
        rememberPlanAllow,
        allowKey,
      );
      if (reason) {
        return { block: true, reason: `pi-plan: bash command rejected by user.\nCommand: ${event.input.command}` };
      }
      return;
    }

    // subagent delegation auto-allowed only when every named agent resolves to read-only.
    // Children do not inherit plan mode, so a mutating agent (worker/general-purpose)
    // can bypass the write gate — keep those behind the confirm prompt below.
    if (event.toolName === "subagent") {
      const names = extractSubagentNames(event.input);
      if (names.length > 0 && await Promise.all(names.map((n) => isSubagentReadOnly(n))).then((rs) => rs.every(Boolean))) {
        return;
      }
    }

    // ponytail: even baseline/unknown custom tools (e.g. obsidian) need confirm unless known-read
    if (!READ_ONLY_TOOLS.has(event.toolName)) {
      if (!ctx.hasUI) return { block: true, reason: `pi-plan: ${event.toolName} requires confirmation but UI is not available.` };
      // subagent approvals are per requested agent set — approving ONE mutating
      // agent must not whitelist every other mutating agent.
      const subagentKey = event.toolName === "subagent"
        ? `subagent:${[...extractSubagentNames(event.input)].sort().join(",")}`
        : event.toolName;
      if (planSessionAllows.has(subagentKey)) return;
      const reason = await planApprovalPrompt(
        ctx,
        `Allow ${event.toolName} in plan mode?`,
        `Tool: ${event.toolName}`,
        rememberPlanAllow,
        subagentKey,
      );
      if (reason) {
        return { block: true, reason: `pi-plan: ${reason}` };
      }
      return;
    }
  });

  /**
   * Inject planning instructions via systemPrompt chaining.
   * This preserves Ponytail, project instructions, and other
   * extensions regardless of load order.
   */
  pi.on("before_agent_start", async (_event, ctx) => {
    // Fresh turn: if a prior turn ended while on a fallback (chain exhausted,
    // retry budget consumed), restore the primary model BEFORE clearing the
    // reference — otherwise the user is silently stranded on the fallback.
    if (primaryModelRef) {
      const primary = parseModel(primaryModelRef);
      const primaryModel = primary ? ctx.modelRegistry.find(primary.provider, primary.id) : undefined;
      if (primaryModel) {
        // Guard so model_select (if emitted for this setModel) cannot record the
        // restored model as a per-mode pick — same guard as every other setModel site.
        applyingStoredModel = true;
        let ok: boolean;
        try {
          ok = await pi.setModel(primaryModel);
        } finally {
          applyingStoredModel = false;
        }
        if (ok) {
          ctx.ui.notify(`Restored primary model: ${primaryModelRef}`, "info");
          primaryModelRef = undefined;
        } else {
          // Keep the reference for a later turn; the user is still on a fallback.
          ctx.ui.notify(`Could not restore primary model ${primaryModelRef} — no API key. Staying on fallback.`, "warning");
        }
      } else {
        // Keep the reference so a later turn (after provider reload) can retry.
        ctx.ui.notify(`Could not restore primary model ${primaryModelRef} — not in registry. Staying on fallback.`, "warning");
      }
    }
    // Fresh turn: reset the fallback chain to the primary model.
    fallbackIndex = 0;
    // One-shot retry: re-apply the plan model that was skipped at startup
    // because auth wasn't configured yet (e.g. before /login). Consumed once —
    // authApplyDone prevents any re-arm, so this can't loop.
    if (pendingAuthApply && !authApplyDone) {
      pendingAuthApply = false;
      authApplyDone = true;
      await applyPlanModeConfig(ctx);
    }
    if (planModeEnabled) {
      const relativePlan = lastPlanPath
        ? relativeToCwd(ctx.cwd, lastPlanPath)
        : `${expandPlansDir(plansDir)}/<timestamp>-<title>.md`;
      const autoFlowArmed = preferences?.autoFlow === true;
      return {
        systemPrompt:
          _event.systemPrompt +
          `\n\n## Plan Mode\n\nYou are in read-only planning mode. Research the codebase and produce a reviewable implementation plan before making changes.\n\nRules:\n- Do not edit source files, configs, lockfiles, or git state.\n- You may read files, search, inspect git state, and use dedicated read/research tools.\n- Bash commands that write to files (redirect, heredoc, sed -i, tee, cp/mv/rm, etc.) or contain command substitution are hard-blocked. Read-only bash commands (ls, grep, find, git status) run automatically — including pipelines/chains whose every segment is read-only (e.g. \`grep foo src | head\`). Test/build/package scripts and other unknown executables require confirmation.\n- ${PLAN_MODE_SERENA_GUIDANCE}\n- Ask concise clarifying questions if requirements are ambiguous. Use ${ASK_USER_QUESTION_TOOL} for consequential open decisions with 2-4 clear options, a recommended default, and an Other/user-opinion path.\n- Do not ask about details you can discover from repository evidence. If the user already gave an opinion, incorporate it instead of asking again.\n- Before calling ${PLAN_TOOL}, if any consequential, user-answerable decision remains, call ${ASK_USER_QUESTION_TOOL} and wait for the answer. Do not place blocking user decisions in the final plan as open questions.\n- Do not use ${ASK_USER_QUESTION_TOOL} to offer approve / execute / implement options. Execution is initiated only by ${autoFlowArmed ? "pi-plan itself (autonomous flow is armed — the plan is approved and executed automatically)" : "/plan-approve (prefilled after the plan is written)"}; ask_user_question is for unresolved clarifying questions only.${autoFlowArmed ? `\n- Autonomous flow is ARMED: after ${PLAN_TOOL} writes the plan, pi-plan approves and executes it without user input. Do not tell the user to press Enter or run /plan-approve; state that execution starts automatically.` : ""}\n- When the plan is ready, call ${PLAN_TOOL} with a complete Markdown plan.\n- The plan file must live in ${expandPlansDir(plansDir)}/. Current/next plan path: ${relativePlan}\n${specGateActive && specPath ? `- An active draft specification is at ${relativeToCwd(ctx.cwd, specPath)}. Read it before refining or approving it; workspace writes remain locked until /specs-approve.\n` : ""}- Goal: honor active system/project/skill constraints. Choose the smallest complete implementation — reuse existing code, stdlib, and native features before adding abstractions.\n\nPlan content should include:\n1. Goal and assumptions.\n2. Key findings with durable file/symbol paths.\n3. Proposed implementation steps.\n4. Verification plan.\n5. Risks, non-blocking open questions, and rejected alternatives if relevant.`,
      };
    }
  });

    /**
   * Session replacement APIs are command-only. Extension-originated
   * sendUserMessage() deliberately skips command routing, so the TUI must
   * submit /plan-approve before showing the approval picker.
   *
   * Instead of showing the picker here (ctx is ExtensionContext — no
   * newSession()), prefill /plan-approve so the command handler runs with
   * the proper ExtensionCommandContext that has newSession().
   *
   * Autonomous mode (pi-plan.autoFlow) instead dispatches the same command
   * through pi.sendUserMessage(..., {expandPromptTemplates:true}) so the
   * command handler runs without a human keypress.
   */
  pi.on("agent_settled", async (_event, ctx) => {
    try {
      if (flow && !planModeEnabled && ["implement", "fix"].includes(flow.phase)) {
        await advanceFlow(ctx);
        return;
      }
      if (goal?.active && !planModeEnabled && !isFlowActive()) {
        await advanceGoal(ctx, goalAccessors);
        return;
      }
      if (
        !planModeEnabled ||
        !planReadyForReview ||
        !lastPlanPath
      )
        return;

      planReadyForReview = false;
      persistState();
      if (preferences?.autoFlow && ctx.mode !== "print") {
        if (!(await workspaceGuardAllows(ctx))) return;
        // Clear any stale approval prefill so a later typed command cannot be
        // concatenated onto it (auto-start needs no editor interaction).
        clearApprovalPrefill(ctx);
        pi.sendUserMessage("/plan-approve flow", { expandPromptTemplates: true });
        ctx.ui.notify("Automatic flow: plan approved, executing (pi-plan.autoFlow).", "info");
        return;
      }
      if (!ctx.hasUI) return;
      // ponytail: prefill command — command handler (ExtensionCommandContext)
      // owns the picker and newSession() call.
      ctx.ui.setEditorText("/plan-approve");
      ctx.ui.notify(
        "Plan ready for approval. Press Enter to run /plan-approve.",
        "info",
      );
    } catch (error) {
      ctx.ui.notify(`pi-plan agent_settled handler failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  });
}
