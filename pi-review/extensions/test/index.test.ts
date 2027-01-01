import assert from "node:assert/strict";
import { describe, it } from "mocha";
import piReviewExtension, { buildReviewPrompt, isReadOnlyBash, parseReviewArgs, parseReviewResult, resolveGitRange } from "../index.ts";

/** Flush pending microtasks and async I/O so review promise chain settles. */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 20));
}

const ACTIONABLE_REVIEW = JSON.stringify({
  summary: "one confirmed issue",
  findings: [{
    severity: "high", file: "src/auth.ts", line: 42, issue: "Expired sessions remain valid.",
    evidence: "The expiry branch returns the session at src/auth.ts:42.",
    expectedBehavior: "Expired sessions are rejected.", suggestedFix: "Return null from the expiry branch.",
    acceptanceCriteria: "The expired-session regression test passes.", blocking: true,
  }],
});

function harness(subagent = false, reviewOutput = '{"summary":"clean","findings":[]}', reviewEventResult?: unknown, subagentError?: string, abortError?: string, execImpl?: (cmd: string, args: string[]) => Promise<any>) {
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const sent: any[] = [];
  const messages: any[] = [];
  const subagentRequests: any[] = [];
  let activeTools = ["read", "edit", "ffgrep", "serena_find_symbol"];
  let thinking = "medium";
  const bus = new Map<string, Function[]>();
  const pi: any = {
    on(name: string, fn: Function) { (handlers[name] ??= []).push(fn); },
    registerCommand(name: string, def: any) { commands[name] = def; },
    getActiveTools: () => [...activeTools],
    setActiveTools: (tools: string[]) => { activeTools = [...tools]; },
    getThinkingLevel: () => thinking,
    setThinkingLevel: (level: string) => { thinking = level; },
    sendUserMessage: (content: string, options: any) => sent.push({ content, options }),
    sendMessage: (message: any) => messages.push(message),
    exec: execImpl ?? (async () => ({ code: 0, stdout: "", stderr: "", killed: false })),
    events: {
      on(name: string, fn: Function) { const list = bus.get(name) ?? []; list.push(fn); bus.set(name, list); },
      emit(name: string, value: any) {
        if (name === "pi-review:run" && reviewEventResult !== undefined && value.accept()) value.respond({ id: value.id, ok: true, result: reviewEventResult });
        if (name === "pi-subagent:run") subagentRequests.push(value);
        if (subagent && name === "pi-subagent:run") {
          value.accept();
          if (abortError) value.signal.addEventListener("abort", () => value.respond({ id: value.id, ok: false, error: abortError }), { once: true });
          else value.respond(subagentError
            ? { id: value.id, ok: false, error: subagentError }
            : { id: value.id, ok: true, result: { messages: [{ role: "assistant", content: [{ type: "text", text: reviewOutput }] }] } });
        }
        for (const fn of bus.get(name) ?? []) fn(value);
      },
    },
  };
  piReviewExtension(pi);
  const ctx: any = {
    cwd: process.cwd(), hasUI: false,
    waitForIdle: async () => {},
    ui: { theme: { fg: (_: string, text: string) => text }, setStatus() {}, notify() {}, select: async () => undefined, editor: async () => undefined },
  };
  return {
    handlers, commands, sent, messages, subagentRequests, ctx,
    emit: (name: string, value: any) => pi.events.emit(name, value),
    tools: () => activeTools,
    thinking: () => thinking,
    setThinking: (level: string) => { thinking = level; },
  };
}

describe("review parsing and shell gate", () => {
  it("parses effort and target", () => assert.deepEqual(parseReviewArgs("xhigh auth only"), { thinking: "xhigh", target: "auth only" }));
  it("allows RTK inspection and blocks mutation/metacharacters", () => {
    assert.equal(isReadOnlyBash("rtk git diff --stat"), true);
    assert.equal(isReadOnlyBash("rtk git reset --hard"), false);
    assert.equal(isReadOnlyBash("find . -delete"), false);
    assert.equal(isReadOnlyBash("git diff | tee out"), false);
    assert.equal(isReadOnlyBash("rg --pre ./evil pattern"), false, "rg preprocessor");
    assert.equal(isReadOnlyBash("rg --pre=./evil pattern"), false, "rg preprocessor =");
    assert.equal(isReadOnlyBash("rg --pr ./evil pattern"), false, "rg preprocessor abbreviation (clap prefix matching)");
    assert.equal(isReadOnlyBash("rg --pr=./evil pattern"), false, "rg preprocessor abbreviation =");
    assert.equal(isReadOnlyBash("rg pattern src"), true, "rg ok");
    assert.equal(isReadOnlyBash("fd -x rm -r tmp"), false, "fd -x exec");
    assert.equal(isReadOnlyBash("fd -X rm tmp"), false, "fd -X exec");
    assert.equal(isReadOnlyBash("fd --exec rm tmp"), false, "fd --exec");
    assert.equal(isReadOnlyBash("fd --exec-batch rm tmp"), false, "fd --exec-batch");
    assert.equal(isReadOnlyBash("fd -Hx rm tmp"), false, "fd combined short flags (-Hx) run exec per match");
    assert.equal(isReadOnlyBash("fd -xrm tmp"), false, "fd attached short-flag value (-xrm) runs rm per match");
    assert.equal(isReadOnlyBash("fd -Hrx tmp"), false, "fd cluster with x anywhere is exec");
    assert.equal(isReadOnlyBash("fd name src"), true, "fd ok");
    assert.equal(isReadOnlyBash("fd -e md src"), true, "fd extension flag without x is ok");
  });

  it("blocks destructive git commands", () => {
    assert.equal(isReadOnlyBash("git branch new-feature"), false, "branch create");
    assert.equal(isReadOnlyBash("git branch -d old-branch"), false, "branch delete");
    assert.equal(isReadOnlyBash("git branch --list"), true, "branch list");
    assert.equal(isReadOnlyBash("git branch --show-current"), true, "branch show-current");
    assert.equal(isReadOnlyBash("git show --output=/tmp/out HEAD"), false, "show --output");
    assert.equal(isReadOnlyBash("git diff --ext-diff"), false, "diff --ext-diff runs external diff drivers");
    assert.equal(isReadOnlyBash("git log -p --textconv"), false, "log --textconv runs textconv filters");
    assert.equal(isReadOnlyBash("git diff --text"), false, "--text (unique-prefix abbrev of --textconv) runs the driver");
    assert.equal(isReadOnlyBash("git diff --ext"), false, "--ext (abbrev of --ext-diff) is driver-inviting");
    assert.equal(isReadOnlyBash("git diff --stat @{u}"), true, "diff --stat upstream ok");
    assert.equal(isReadOnlyBash("git log --oneline --output=/tmp/log"), false, "log --output");
    assert.equal(isReadOnlyBash("git diff --output=/tmp/patch"), false, "diff --output");
    assert.equal(isReadOnlyBash("git show HEAD"), true, "show ok");
    assert.equal(isReadOnlyBash("git log --oneline -5"), true, "log ok");
    assert.equal(isReadOnlyBash("awk -i inplace '1' tracked.txt"), false, "awk inplace");
    assert.equal(isReadOnlyBash("sed -n 'w output.txt' input.txt"), false, "sed w command");
    assert.equal(isReadOnlyBash("sed 'w /tmp/out' input"), false, "sed w path");
    assert.equal(isReadOnlyBash("sed -n -e \"w output.txt\" input.txt"), false, "sed -e w");
    assert.equal(isReadOnlyBash("sed -n '1w output.txt' input.txt"), false, "sed addr w");
    assert.equal(isReadOnlyBash("sed 's/a/b/w output.txt' input.txt"), false, "sed s///w");
    assert.equal(isReadOnlyBash("sed -n 'p' input.txt"), false, "sed no-w blocked");
    assert.equal(isReadOnlyBash("sed -n '1,10p' input.txt"), false, "sed print blocked");
    assert.equal(isReadOnlyBash("find . -fprint output.txt"), false, "find fprint");
    assert.equal(isReadOnlyBash("find . -fls output.txt"), false, "find fls");
    assert.equal(isReadOnlyBash("find . -fprintf output.txt '%p'"), false, "find fprintf");
    assert.equal(isReadOnlyBash("sort -o output.txt input.txt"), false, "sort output");
    assert.equal(isReadOnlyBash("sort -no output.txt input.txt"), false, "sort combined -no");
    assert.equal(isReadOnlyBash("sort -on output.txt input.txt"), false, "sort combined -on");
    assert.equal(isReadOnlyBash("sort -n input.txt"), true, "sort numeric ok");
    assert.equal(isReadOnlyBash("find . -name '*.ts'"), true, "find ok");
    // Package managers can execute repository-controlled lifecycle scripts.
    for (const command of ["npm test", "npm pack --dry-run", "npm audit", "yarn test", "pnpm test"]) {
      assert.equal(isReadOnlyBash(command), false, `${command} blocked`);
    }
  });

  it("textconv-armed repo: patch-rendering git commands need explicit driver-off flags", async () => {
    const mod = await import("../index");
    mod.setTextconvArmed(true);
    try {
      const { isReadOnlyBash: armed } = mod;
      assert.equal(armed("git diff"), false, "git diff runs configured textconv by default");
      assert.equal(armed("git show"), false, "git show renders a patch");
      assert.equal(armed("git log -p"), false, "log -p renders patches");
      // -u is a -p alias; -U<n>/--cc/-c imply patch output and run the filter
      // (verified live on git 2.55).
      assert.equal(armed("git log -u"), false, "log -u is a -p alias — renders patches");
      assert.equal(armed("git log -U3"), false, "log -U<n> implies patch output");
      assert.equal(armed("git log --cc"), false, "log --cc renders combined patches");
      assert.equal(armed("git log -c"), false, "log -c renders combined patches");
      // A patch flag beats a summary flag: stat+patch combos render a patch and
      // fired the filter in clean-room probes — they must NOT slip past the
      // armed block via the --stat negative lookahead into the allowlist.
      assert.equal(armed("git diff --stat -p"), false, "stat+patch combo renders a patch");
      assert.equal(armed("git show --stat --patch"), false, "show stat+patch renders a patch");
      assert.equal(armed("git diff --stat -u"), false, "stat+-u combo renders a patch");
      assert.equal(armed("git diff --numstat -p"), false, "numstat+patch renders a patch");
      // A SINGLE off-flag leaves the other driver kind armed — the probe
      // matches both textconv and driver configs, so both flags are required.
      assert.equal(armed("git log -u --no-ext-diff"), false, "--no-ext-diff alone leaves the textconv filter armed");
      assert.equal(armed("git log -u --no-textconv"), false, "--no-textconv alone leaves an external driver armed");
      assert.equal(armed("git diff --no-textconv --no-ext-diff"), true, "both off-flags together are safe");
      assert.equal(armed("git show --no-textconv --no-ext-diff"), true, "both off-flags on show are safe");
      assert.equal(armed("git status --short"), true, "status never renders patches");
      assert.equal(armed("git log --oneline -5"), true, "log without -p shows no patches");
      assert.equal(armed("git log --stat"), true, "summary-only forms are patch-free");
      assert.equal(armed("git log -w"), true, "whitespace-ignore alone renders no patch");
      assert.equal(armed("git log -M"), true, "rename-detection alone renders no patch");
      assert.equal(armed("git diff --stat @{u}"), true, "summary-only diff stays allowed while armed");
      assert.equal(armed("git show --stat"), true, "summary-only show stays allowed while armed");
      assert.equal(armed("git rev-parse HEAD"), true, "rev-parse is patch-free");
    } finally {
      mod.setTextconvArmed(false);
    }
  });

  it('allows read-only git diff variants and rejects multiline commands', () => {
    assert.equal(isReadOnlyBash("git diff --name-status @{u}"), true, "diff name-status");
    assert.equal(isReadOnlyBash("git diff --stat @{u}"), true, "diff stat");
    assert.equal(isReadOnlyBash("git diff --name-only HEAD~5..HEAD"), true, "diff name-only range");
    assert.equal(isReadOnlyBash("git diff --cached --name-status"), true, "diff cached name-status");
    assert.equal(isReadOnlyBash("git diff --diff-filter=M --name-only"), true, "diff filter");
    assert.equal(isReadOnlyBash("git diff --no-index a b"), true, "diff no-index");
    // Multiline attempts are rejected
    assert.equal(isReadOnlyBash("git diff\nrm -rf ."), false, "multiline diff newline");
    assert.equal(isReadOnlyBash("git diff\r\nrm -rf ."), false, "multiline diff crlf");
    assert.equal(isReadOnlyBash("rtk git diff --stat\r\ngit reset --hard"), false, "rtk multiline");
  });

  it("resolves git range for branch and custom presets", () => {
    assert.equal(resolveGitRange("branch", ""), "@{upstream}...HEAD");
    assert.equal(resolveGitRange("default", ""), "@{upstream}...HEAD");
    assert.equal(resolveGitRange("custom", "main...feature"), "main...feature");
    assert.equal(resolveGitRange("uncommitted", ""), undefined);
    assert.equal(resolveGitRange("custom", "auth bug"), undefined);
  });
  it("requires the actionable finding contract", () => {
    assert.equal(parseReviewResult(ACTIONABLE_REVIEW).findings[0].expectedBehavior, "Expired sessions are rejected.");
    for (const field of ["file", "issue", "evidence", "expectedBehavior", "suggestedFix", "acceptanceCriteria"]) {
      const incomplete = JSON.parse(ACTIONABLE_REVIEW);
      incomplete.findings[0][field] = " ";
      assert.equal(parseReviewResult(JSON.stringify(incomplete)).summary, "Reviewer returned malformed structured output", field);
    }
    for (const line of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const invalid = JSON.parse(ACTIONABLE_REVIEW);
      invalid.findings[0].line = line;
      assert.equal(parseReviewResult(JSON.stringify(invalid)).summary, "Reviewer returned malformed structured output", String(line));
    }
    assert.equal(parseReviewResult("").findings[0].evidence, "Reviewer returned no textual output.");
    assert.equal(parseReviewResult("").findings[0].line, 1);
    assert.equal(parseReviewResult('{"summary":"   ","findings":[]}').summary, "Reviewer returned malformed structured output");
    assert.match(parseReviewResult(`${" ".repeat(1000)}not json`).findings[0].evidence, /not json/);
  });
  it("treats malformed reviewer output as blocking", () => assert.equal(parseReviewResult("not json").findings[0].blocking, true));
  it("parses the valid JSON fence after a leading non-JSON fence (regression)", () => {
    const output = [
      "Here is the diff under review:",
      "```diff",
      "+ expiredSessions.reject();",
      "```",
      "And the structured result:",
      "```json",
      ACTIONABLE_REVIEW,
      "```",
    ].join("\n");
    const result = parseReviewResult(output);
    assert.equal(result.summary, JSON.parse(ACTIONABLE_REVIEW).summary, "valid fence parsed, not the diff one");
    assert.notEqual(result.summary, "Reviewer returned malformed structured output");
  });
  it("falls back to malformed when every fence fails to parse", () => {
    const output = "```diff\n+ only a diff, no json\n```\n```json\n{not json}\n```";
    assert.equal(parseReviewResult(output).summary, "Reviewer returned malformed structured output");
  });
});

describe("review lifecycle", () => {
  it("forwards review event timeouts to the isolated subagent", async () => {
    const h = harness(true);
    let response: any;
    h.emit("pi-review:run", {
      id: "review-1",
      cwd: process.cwd(),
      prompt: "Review this change",
      timeout: 600_000,
      accept: () => true,
      respond: (value: any) => { response = value; },
    });
    await flush();
    assert.equal(h.subagentRequests.length, 1);
    assert.equal(h.subagentRequests[0].timeout, 600_000);
    assert.equal(response?.ok, true);
  });

  it("preserves isolated reviewer failure reasons", async () => {
    const h = harness(true, undefined, undefined, "Idle timeout after 180000ms");
    let response: any;
    h.emit("pi-review:run", { id: "review-error", cwd: process.cwd(), prompt: "Review this change", accept: () => true, respond: (value: any) => { response = value; } });
    await flush();
    assert.equal(h.subagentRequests.length, 1);
    assert.equal(response?.ok, false);
    assert.equal(response?.error, "Idle timeout after 180000ms");
  });

  it("keeps the idle-timeout reason when abort synchronously responds", async () => {
    const h = harness(true, undefined, undefined, undefined, "Sub-agent aborted");
    let response: any;
    h.emit("pi-review:run", { id: "review-timeout", cwd: process.cwd(), prompt: "Review this change", timeout: 25, accept: () => true, respond: (value: any) => { response = value; } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(response?.ok, false);
    assert.equal(response?.error, "Reviewer idle timeout");
  });

  it("uses isolated review when available without changing parent tools", async () => {
    const h = harness(true);
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.equal(h.messages.length, 0, "no sendMessage calls");
    assert.equal(h.sent.length, 1, "result via sendUserMessage");
    assert.equal(h.sent[0].content.startsWith("No findings"), true);
    assert.deepEqual(h.tools(), ["read", "edit", "ffgrep", "serena_find_symbol"]);
  });

  it("formats actionable findings for the parent", async () => {
    const h = harness(true, ACTIONABLE_REVIEW);
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.match(h.sent[0].content, /high · blocking/);
    assert.match(h.sent[0].content, /Expected: Expired sessions are rejected\./);
    assert.match(h.sent[0].content, /Acceptance: The expired-session regression test passes\./);
  });

  it("shows non-blocking status and fails closed on invalid review-event results", async () => {
    const nonBlocking = JSON.parse(ACTIONABLE_REVIEW);
    nonBlocking.findings[0].blocking = false;
    const formatted = harness(true, JSON.stringify(nonBlocking));
    await formatted.commands.review.handler("changes", formatted.ctx);
    await flush();
    assert.match(formatted.sent[0].content, /high · non-blocking/);

    const malformed = harness(false, undefined, { summary: " ", findings: [] });
    await malformed.commands.review.handler("changes", malformed.ctx);
    await flush();
    assert.match(malformed.sent[0].content, /The independent review result could not be parsed/);
  });

  it("falls back locally, composes one-turn prompt, and restores once on agent_settled", async () => {
    const h = harness(false);
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.equal(h.messages.length, 0, "no sendMessage calls");
    assert.equal(h.sent.length, 1, "one user message triggered by fallback");
    assert.deepEqual(h.tools(), ["read", "ffgrep", "serena_find_symbol", "bash", "grep", "find", "ls"]);
    const prompt = await h.handlers.before_agent_start[0]({ systemPrompt: "BASE" }, h.ctx);
    assert.equal(prompt.systemPrompt.startsWith("BASE"), true);
    assert.equal("message" in prompt, false);
    await h.handlers.agent_settled[0]({}, h.ctx);
    await h.handlers.agent_settled[0]({}, h.ctx);
    assert.deepEqual(h.tools(), ["read", "edit", "ffgrep", "serena_find_symbol"]);
    assert.equal(h.thinking(), "medium");
  });

  it("restores thinking level even when it falls outside the known list (0.2.13)", async () => {
    // The old whitelist check turned any SDK drift (new/renamed level) into
    // undefined, which leaveLocalReview's `if` skipped — the session stayed
    // stuck at the review thinking level. Capture is now unconditional.
    const h = harness(false);
    h.setThinking("ultra");
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.equal(h.thinking(), "high", "review level applied");
    await h.handlers.agent_settled[0]({}, h.ctx);
    assert.equal(h.thinking(), "ultra", "original level restored");
  });

  it("undefined captured level is never pushed back into the host on restore", async () => {
    // Host drift where getThinkingLevel() returns undefined: restoring it would
    // corrupt the level. leaveLocalReview guards with typeof === "string", so
    // the session stays at the review level (least surprise) instead of
    // becoming undefined.
    const h = harness(false);
    h.setThinking(undefined as unknown as string);
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.equal(h.thinking(), "high", "review level applied");
    await h.handlers.agent_settled[0]({}, h.ctx);
    assert.equal(h.thinking(), "high", "undefined never restored — stays at review level");
  });

  it("session_shutdown drops leaked review-mode state (session replaced without agent_settled)", async () => {
    const h = harness(false);
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.deepEqual(h.tools(), ["read", "ffgrep", "serena_find_symbol", "bash", "grep", "find", "ls"], "review mode active");
    assert.equal(h.thinking(), "high");
    await h.handlers.session_shutdown[0]({}, h.ctx);
    assert.deepEqual(h.tools(), ["read", "ffgrep", "serena_find_symbol", "bash", "grep", "find", "ls"], "tools untouched — host owns session replacement");
    assert.equal(h.thinking(), "high", "thinking untouched — host owns session replacement");
    // A stale agent_settled after shutdown must not "restore" the pre-review
    // snapshot into the replacement session.
    await h.handlers.agent_settled[0]({}, h.ctx);
    assert.deepEqual(h.tools(), ["read", "ffgrep", "serena_find_symbol", "bash", "grep", "find", "ls"], "post-shutdown agent_settled is a no-op");
    assert.equal(h.thinking(), "high", "post-shutdown agent_settled is a no-op");
  });
});

describe("review prompt builder and git evidence gate", () => {
  it("builds preset-specific prompts with the target embedded", () => {
    assert.match(buildReviewPrompt("default", ""), /Inspect Git state with read-only tools/);
    assert.match(buildReviewPrompt("branch", ""), /Compare against upstream\/base branch/);
    assert.match(buildReviewPrompt("uncommitted", ""), /Staged, unstaged, and untracked changes only\./);
    assert.match(buildReviewPrompt("custom", ""), /Review the target or focus area supplied by the user\./);
    const targeted = buildReviewPrompt("custom", "auth module");
    assert.match(targeted, /Target or additional instructions:\nauth module/);
    assert.match(targeted, /structured JSON contract/);
    assert.equal(buildReviewPrompt("uncommitted", "").includes("Compare against upstream/base branch"), false, "uncommitted has no branch range hint");
  });

  it("fails closed when primary git evidence collection fails", async () => {
    const h = harness(false, undefined, undefined, undefined, undefined,
      async () => ({ code: 1, stdout: "", stderr: "fatal: not a git repository", killed: false }));
    let response: any;
    h.emit("pi-review:run", {
      id: "review-gitfail", cwd: process.cwd(), prompt: "Review this change",
      accept: () => true, respond: (value: any) => { response = value; },
    });
    await flush();
    assert.equal(response?.ok, false);
    assert.equal(response?.error, "Reviewer Git evidence collection failed");
  });

  it("fails closed when a required custom range cannot be resolved", async () => {
    const h = harness(false, undefined, undefined, undefined, undefined,
      async (_cmd: string, args: string[]) => args[0] === "log"
        ? { code: 128, stdout: "", stderr: "unknown revision", killed: false }
        : { code: 0, stdout: "", stderr: "", killed: false });
    let response: any;
    h.emit("pi-review:run", {
      id: "review-rangefail", cwd: process.cwd(), prompt: "Review this change",
      gitRange: "main...feature", requireExactRange: true,
      accept: () => true, respond: (value: any) => { response = value; },
    });
    await flush();
    assert.equal(response?.ok, false);
    assert.equal(response?.error, "Reviewer Git range could not be resolved");
  });

  it("fails closed when Git evidence exceeds the byte cap", async () => {
    const h = harness(false, undefined, undefined, undefined, undefined,
      async () => ({ code: 0, stdout: "x".repeat(11 * 1024), stderr: "", killed: false }));
    let response: any;
    h.emit("pi-review:run", {
      id: "review-bytecap", cwd: process.cwd(), prompt: "Review this change",
      accept: () => true, respond: (value: any) => { response = value; },
    });
    await flush();
    assert.equal(response?.ok, false);
    assert.equal(response?.error, "Reviewer Git evidence exceeds the configured limit");
  });

  it("listener treats a throwing acceptor as declined but resolves the request (0.2.17)", async () => {
    // A throw inside accept() must not escape the emit chain (that strands
    // callers mid-flight) — and a waiting consumer must not hang either, so
    // the throw path responds ok:false instead of relying on the no-accept
    // "unavailable" convention.
    const h = harness(false);
    let response: any;
    h.emit("pi-review:run", {
      id: "review-accept-throw", cwd: process.cwd(), prompt: "Review this change",
      accept: () => { throw new Error("acceptor blew up"); },
      respond: (value: any) => { response = value; },
    });
    await flush();
    assert.equal(response?.ok, false, "throw resolved as failure");
    assert.equal(response?.error, "Reviewer accept handler failed");
  });

  it("/review survives a listener-side accept() throw without crashing the handler", async () => {
    // The command's own accept() runs first (its accepted flag flips before
    // any user-visible work). The listener then wraps the same acceptor in
    // try/catch: a synchronous throw inside accept() is treated as declined
    // instead of propagating out of the emit chain and stranding local review
    // mode with no resolution.
    const h = harness(false);
    const inner = h.emit;
    (h as any).emit = (name: string, value: any) => {
      (h as any).emit = inner;
      if (name === "pi-review:run" && value?.accept) {
        const realAccept = value.accept;
        value.accept = () => { realAccept.call(value); throw new Error("listener-side throw"); };
      }
      return inner.call(h, name, value);
    };
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    assert.equal(h.messages.length, 0, "no isolated run");
    assert.equal(h.sent.length, 1, "review not stranded — listener's ok:false resolve drives the local fallback");
    assert.match(h.sent[0].content, /Inspect Git state with read-only tools/, "fallback prompt delivered");
  });

  it("passes blockedKind: question when selecting review scope", async () => {
    const h = harness(false);
    let selectOpts: any;
    h.ctx.hasUI = true;
    h.ctx.ui.select = async (_title: string, _choices: string[], opts?: any) => {
      selectOpts = opts;
      return "Cancel";
    };
    await h.commands.review.handler("", h.ctx);
    assert.deepEqual(selectOpts, { blockedKind: "question" });
  });

  it("before_agent_start handles custom-message events without crashing", async () => {
    const h = harness(false);
    await h.commands.review.handler("changes", h.ctx);
    await flush();
    const res = await h.handlers.before_agent_start[0]({
      type: "before_agent_start",
      messageType: "custom",
      message: { role: "custom", customType: "trigger", content: "wake", display: false, timestamp: 0 },
      systemPrompt: "Base",
    }, h.ctx);
    assert.match(res?.systemPrompt ?? "", /Read-only review mode/);
  });
});
