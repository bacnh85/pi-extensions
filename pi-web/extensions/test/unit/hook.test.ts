/**
 * Unit tests for pi-web before_agent_start routing-guidance injection.
 *
 * The routing protocol should be injected ONLY when a web_* tool is active,
 * so sessions without pi-web (or recon agents with no extension tools) carry
 * zero overhead. Previously this guidance was forced always-on via the global
 * AGENTS.md; now it self-injects from this extension.
 */

import { expect } from "chai";
import piWebExtension from "../../index";
import { __keepaliveDebug, ensureKeepalive, stopKeepalive } from "../../lib/gemini-auth";

function harness(activeTools: string[] = []) {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = {
    registerTool(tool: any) { tools[tool.name] = tool; },
    on(name: string, handler: Function) { (handlers[name] ??= []).push(handler); },
    getActiveTools: () => activeTools,
  };
  piWebExtension(pi);
  return { tools, handlers };
}

function callHook(handlers: Record<string, Function[]>, selectedTools: string[] | undefined) {
  return handlers.before_agent_start[0]({
    systemPrompt: "BASE",
    systemPromptOptions: { selectedTools },
  });
}

describe("pi-web before_agent_start routing guidance", () => {
  it("registers eleven web_* tools", () => {
    const { tools } = harness();
    const webTools = Object.keys(tools).filter((n) => n.startsWith("web_"));
    expect(webTools).to.have.length(11);
  });

  it("injects routing guidance when a web_* tool is active", async () => {
    const { handlers } = harness();
    const result = await callHook(handlers, ["read", "web_search"]);
    expect(result.systemPrompt).to.include("BASE");
    expect(result.systemPrompt).to.include("Web Tool Routing (pi-web)");
    expect(result.systemPrompt).to.include("Firecrawl Search is weak on domain-specific queries");
  });

  it("does not inject when no web_* tool is active", async () => {
    const { handlers } = harness();
    const result = await callHook(handlers, ["read", "bash", "grep"]);
    // No systemPrompt returned → undefined result keeps the prompt unchanged.
    expect(result).to.equal(undefined);
  });

  it("falls back to pi.getActiveTools() when selectedTools is undefined", async () => {
    const { handlers } = harness(["read", "web_search"]);
    const result = await callHook(handlers, undefined);
    expect(result.systemPrompt).to.include("Web Tool Routing (pi-web)");
  });

  it("does not inject when selectedTools is undefined and no web_* tool is active", async () => {
    const { handlers } = harness(["read", "bash"]);
    const result = await callHook(handlers, undefined);
    expect(result).to.equal(undefined);
  });

  it("handles Pi 1.2+ custom-message before_agent_start events without crashing", async () => {
    const { handlers } = harness();
    const result = await handlers.before_agent_start[0]({
      messageType: "custom",
      message: { role: "custom", customType: "wakeup", content: "ping", display: false },
      systemPrompt: "BASE",
      systemPromptOptions: { selectedTools: ["web_search"] },
    });
    expect(result.systemPrompt).to.include("Web Tool Routing (pi-web)");
  });

  it("injects when web_* is only in getActiveTools() (selectedTools omits extension tools)", async () => {
    const { handlers } = harness(["web_search"]);
    const result = await callHook(handlers, ["read", "bash"]);
    expect(result.systemPrompt).to.include("Web Tool Routing (pi-web)");
  });

  it("suppresses guidance when web_* tools are in hiddenTools", async () => {
    const { handlers } = harness(["web_search"]);
    const result = await handlers.before_agent_start[0]({
      systemPrompt: "BASE",
      systemPromptOptions: { selectedTools: ["read", "web_search"], hiddenTools: ["web_search"] },
    });
    expect(result).to.equal(undefined);
  });

  it("stops an armed gemini-auth keepalive timer on session_shutdown", async () => {
    const prev = process.env.GEMINI_WEB_KEEPALIVE;
    process.env.GEMINI_WEB_KEEPALIVE = "1";
    try {
      ensureKeepalive({ psid: "test-psid" }, { intervalMs: 60_000 });
      expect(__keepaliveDebug().armed).to.equal(true);
      const { handlers } = harness();
      expect(handlers.session_shutdown).to.have.length.greaterThan(0);
      await handlers.session_shutdown[0]({ type: "session_shutdown", reason: "reload" }, {});
      expect(__keepaliveDebug().armed).to.equal(false);
    } finally {
      stopKeepalive();
      if (prev === undefined) delete process.env.GEMINI_WEB_KEEPALIVE;
      else process.env.GEMINI_WEB_KEEPALIVE = prev;
    }
  });
});
