import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "chai";
import { MuninClient } from "@kalera/munin-sdk";
import { OUTPUT_MAX_BYTES } from "../lib/helpers";
import muninExtension from "../index";

const ENV_KEYS = ["MUNIN_API_KEY", "MUNIN_PROJECT", "MUNIN_BASE_URL", "PI_CODING_AGENT_DIR"] as const;

function harness(confirm = false) {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const notifications: string[] = [];
  const confirmCalls: Array<{ title: string; message: string; opts?: Record<string, unknown> }> = [];
  const pi: any = {
    registerTool(tool: any) { tools[tool.name] = tool; },
    registerCommand(name: string, command: any) { commands[name] = command; },
    on(name: string, handler: Function) { (handlers[name] ??= []).push(handler); },
  };
  muninExtension(pi);
  const ctx: any = {
    cwd: process.cwd(),
    isProjectTrusted: () => true,
    ui: {
      confirm: async (title: string, message: string, opts?: Record<string, unknown>) => {
        confirmCalls.push({ title, message, opts });
        return confirm;
      },
      notify: (message: string) => notifications.push(message),
    },
  };
  return { tools, handlers, commands, notifications, confirmCalls, ctx };
}

describe("pi-munin extension", () => {
  let dirs: string[];
  let originalEnv: Record<string, string | undefined>;
  let originalCapabilities: typeof MuninClient.prototype.capabilities;
  let originalInvoke: typeof MuninClient.prototype.invoke;

  beforeEach(() => {
    dirs = [];
    originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-munin-test-global-"));
    dirs.push(process.env.PI_CODING_AGENT_DIR);
    originalCapabilities = MuninClient.prototype.capabilities;
    originalInvoke = MuninClient.prototype.invoke;
  });

  afterEach(() => {
    MuninClient.prototype.capabilities = originalCapabilities;
    MuninClient.prototype.invoke = originalInvoke;
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function projectDir(): string {
    const cwd = mkdtempSync(join(tmpdir(), "pi-munin-test-project-"));
    dirs.push(cwd);
    writeFileSync(join(cwd, ".env.local"), "MUNIN_API_KEY=project-key\nMUNIN_PROJECT=project-id\n");
    return cwd;
  }

  it("registers eight tools with named prompt guidelines", () => {
    const { tools } = harness();
    expect(Object.keys(tools)).to.have.length(8);
    for (const tool of Object.values(tools) as any[]) {
      for (const guideline of tool.promptGuidelines) expect(guideline).to.include(tool.name);
    }
    expect(tools.munin_delete.parameters.properties).to.not.have.property("force");
  });

  it("uses trusted project env in the prompt hook and status command", async () => {
    const h = harness();
    h.ctx.cwd = projectDir();
    const result = await h.handlers.before_agent_start[0]({ systemPrompt: "BASE" }, h.ctx);
    expect(result.systemPrompt).to.include("Munin Memory Protocol");
    // Condensed protocol sections (not just a 2-line header anymore).
    expect(result.systemPrompt).to.include("### Before acting");
    expect(result.systemPrompt).to.include("### What to store");
    expect(result.systemPrompt).to.include("### Memory shape");
    expect(result.systemPrompt).to.include("### Lifecycle and safety");
    // BASE prompt preserved after the header.
    expect(result.systemPrompt).to.include("BASE");
    await h.commands["munin-status"].handler("", h.ctx);
    expect(h.notifications[0]).to.include("Project: project-id");
  });

  it("treats absent isProjectTrusted callback as untrusted (no throw)", async () => {
    // Pins the ?. calls — reverting either the munin-status handler or the
    // before_agent_start hook to a direct ctx.isProjectTrusted() call throws
    // TypeError instead of degrading to untrusted-default behaviour.
    // Untrusted default: cwd .env.local is NOT read, so the project key here is
    // invisible → header skipped, status command reports the missing key.
    const h = harness();
    delete h.ctx.isProjectTrusted;
    h.ctx.cwd = projectDir();
    const result = await h.handlers.before_agent_start[0]({ systemPrompt: "BASE" }, h.ctx);
    expect(result).to.equal(undefined);
    await h.commands["munin-status"].handler("", h.ctx);
    expect(h.notifications[0]).to.include("Munin Status: MUNIN_API_KEY is required");
  });

  it("trusted isProjectTrusted still reads project env", async () => {
    const h = harness();
    h.ctx.cwd = projectDir();
    await h.commands["munin-status"].handler("", h.ctx);
    expect(h.notifications[0]).to.include("Project: project-id");
  });

  it("throws for invalid munin_store tags", async () => {
    const { tools, ctx } = harness();
    try {
      await tools.munin_store.execute("id", {
        key: "valid-key",
        title: "Title",
        content: "Content",
        tags: "type:fact",
      }, undefined, undefined, ctx);
      expect.fail("Expected invalid tags to throw");
    } catch (error) {
      expect((error as Error).message).to.include("Tag validation failed");
    }
  });

  it("cancels delete and share before SDK dispatch and passes blockedKind permission", async () => {
    const { tools, ctx, confirmCalls } = harness(false);
    MuninClient.prototype.invoke = async () => { throw new Error("SDK should not be called"); };
    const deleted = await tools.munin_delete.execute("id", { key: "memory-key" }, undefined, undefined, ctx);
    const shared = await tools.munin_share.execute("id", {
      memory_ids: ["memory-id"],
      target_project_ids: ["target-id"],
    }, undefined, undefined, ctx);
    expect(deleted.details.cancelled).to.equal(true);
    expect(shared.details.cancelled).to.equal(true);
    expect(confirmCalls).to.have.length(2);
    expect(confirmCalls[0].opts).to.deep.equal({ blockedKind: "permission" });
    expect(confirmCalls[1].opts).to.deep.equal({ blockedKind: "permission" });
  });

  it("handles Pi 1.2+ custom-message before_agent_start events cleanly", async () => {
    const h = harness();
    h.ctx.cwd = projectDir();
    const result = await h.handlers.before_agent_start[0]({
      messageType: "custom",
      message: { role: "custom", customType: "wakeup", content: "ping", display: false },
      systemPrompt: "BASE",
    }, h.ctx);
    expect(result.systemPrompt).to.include("Munin Memory Protocol");
  });

  it("calls capabilities with forceRefresh instead of a project payload", async () => {
    const { tools, ctx } = harness();
    process.env.MUNIN_API_KEY = "key";
    process.env.MUNIN_PROJECT = "project";
    const args: unknown[] = [];
    MuninClient.prototype.capabilities = async function (forceRefresh?: boolean) {
      args.push(forceRefresh);
      return { specVersion: "v1" } as any;
    };
    const result = await tools.munin_capabilities.execute("id", {}, undefined, undefined, ctx);
    expect(args).to.deep.equal([true]);
    expect(result.content[0].text).to.include("Spec Version: v1");
  });

  // ── tool_result error sanitization hook (anti-injection path) ──────────

  it("tool_result hook strips a prior 'Munin <type> error:' prefix (no double-wrap)", async () => {
    const h = harness();
    const hook = h.handlers.tool_result[0];
    const out = await hook({
      toolName: "munin_search",
      isError: true,
      content: [{ type: "text", text: "Munin auth error: unauthorized: invalid api key" }],
    });
    // A previous sanitization pass already added the prefix — the hook must
    // re-wrap once, not stack "Munin auth error: " twice.
    expect(out.content[0].text).to.equal("Munin auth error: unauthorized: invalid api key");
    expect(out.details.errorType).to.equal("auth");
  });

  it("tool_result hook bounds oversized munin error output", async () => {
    const h = harness();
    const hook = h.handlers.tool_result[0];
    const huge = "network error: " + "x".repeat(120 * 1024);
    const out = await hook({ toolName: "munin_get", isError: true, content: [{ type: "text", text: huge }] });
    expect(out.content[0].text.length).to.be.at.most(OUTPUT_MAX_BYTES + 200, "bounded to max bytes + marker slack");
    expect(out.content[0].text).to.include("[Munin output truncated:");
    expect(out.details.errorType).to.equal("network");
  });

  it("tool_result hook unwinds a DOUBLY-wrapped 'Munin <type> error:' prefix in a loop", async () => {
    const h = harness();
    const hook = h.handlers.tool_result[0];
    const out = await hook({
      toolName: "munin_search",
      isError: true,
      content: [{ type: "text", text: "Munin auth error: Munin network error: fetch failed" }],
    });
    // Both stacked prefixes strip — the result never re-presents the stack.
    expect(out.content[0].text).to.not.include("Munin auth error: Munin");
    expect(out.content[0].text).to.include("fetch failed");
  });

  it("tool_result hook ignores non-munin tools and successful results", async () => {
    const h = harness();
    const hook = h.handlers.tool_result[0];
    expect(await hook({ toolName: "read", isError: true, content: [{ type: "text", text: "boom" }] })).to.equal(undefined);
    expect(await hook({ toolName: "munin_search", isError: false, content: [{ type: "text", text: "ok" }] })).to.equal(undefined);
  });
});
