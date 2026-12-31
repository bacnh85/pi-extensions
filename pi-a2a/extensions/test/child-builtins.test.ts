/// Regression tests for native Pi SDK built-in extensions (`codemode`,
/// `tool-search`, `mcp`) and host `defaultTools` forwarding in inbound A2A
/// child sessions.
import { describe, it, afterEach } from "mocha";
import { expect } from "chai";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as sdk from "@earendil-works/pi-coding-agent";
import { makeTempDir } from "./tmp.js";
import { childBuiltinExtensionFactories } from "../index.js";

describe("childBuiltinExtensionFactories & SDK child initialization", () => {
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupAgentDir(opts: { disableMcp?: boolean } = {}): string {
    const dir = makeTempDir("pi-a2a-builtins-");
    tempDirs.push(dir);
    const fixture = join(dir, "mcp-fixture.mjs");
    writeFileSync(
      fixture,
      [
        'import { createInterface } from "node:readline";',
        'const tools = [',
        '  { name: "allowed_read", description: "read fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },',
        '  { name: "hidden_write", description: "write fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },',
        '];',
        'for await (const line of createInterface({ input: process.stdin })) {',
        '  const m = JSON.parse(line);',
        '  if (m.id === undefined) continue;',
        '  let result = {};',
        '  if (m.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };',
        '  else if (m.method === "tools/list") result = { tools };',
        '  else if (m.method === "tools/call") result = { content: [{ type: "text", text: "ok" }] };',
        '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");',
        '}',
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [fixture],
            exposure: "hidden",
            toolExposure: { allowed_read: "codemode" },
          },
        },
      }),
    );
    chmodSync(join(dir, "mcp.json"), 0o600);
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        enableInstallTelemetry: false,
        extensions: opts.disableMcp ? ["-builtin:mcp"] : [],
      }),
    );
    return dir;
  }

  async function createChild(opts: {
    agentDir: string;
    withBuiltins: boolean;
    defaultTools?: string[];
  }) {
    process.env.PI_CODING_AGENT_DIR = opts.agentDir;
    const settingsManager = sdk.SettingsManager.inMemory({
      ...(opts.defaultTools !== undefined ? { defaultTools: opts.defaultTools } : {}),
      compaction: { enabled: true, keepRecentTokens: 20_000 },
    });
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: opts.agentDir,
      agentDir: opts.agentDir,
      ...(opts.withBuiltins
        ? { extensionFactories: childBuiltinExtensionFactories(sdk as unknown as Record<string, unknown>) }
        : {}),
    });
    await resourceLoader.reload({ resolveProjectTrust: async () => false });
    const { session } = await sdk.createAgentSession({
      cwd: opts.agentDir,
      agentDir: opts.agentDir,
      sessionManager: sdk.SessionManager.inMemory(opts.agentDir),
      settingsManager,
      resourceLoader,
    });
    await session.bindExtensions({ mode: "print" });
    return session;
  }

  it("returns the three CLI built-in factories on current SDK and degrades cleanly on older SDKs", () => {
    const factories = childBuiltinExtensionFactories(sdk as unknown as Record<string, unknown>);
    expect(factories.map((f) => f.name)).to.deep.equal(["codemode", "tool-search", "mcp"]);
    for (const f of factories) {
      expect(f.replaceable).to.equal(true);
      expect(f.builtin).to.equal(true);
      expect(f.factory).to.be.a("function");
    }
    expect(childBuiltinExtensionFactories({})).to.deep.equal([]);
  });

  it("exposes native MCP/codemode/tool_search and preserves defaultTools when built-in factories are passed", async function () {
    this.timeout(15_000);
    const agentDir = setupAgentDir();

    const baseline = await createChild({ agentDir, withBuiltins: false });
    try {
      expect(baseline.getActiveToolNames()).to.not.include("tool_search");
      expect(baseline.getCallableToolNames().some((n) => n.startsWith("mcp__"))).to.equal(false);
    } finally {
      baseline.dispose();
    }

    const defaults = ["read", "codemode", "tool_search"];
    const patched = await createChild({ agentDir, withBuiltins: true, defaultTools: defaults });
    try {
      const deadline = Date.now() + 10_000;
      while (!patched.getCallableToolNames().includes("mcp__demo__allowed_read") && Date.now() < deadline) {
        await delay(25);
      }
      expect(patched.getCallableToolNames()).to.include("mcp__demo__allowed_read");
      expect(patched.getCallableToolNames()).to.not.include("mcp__demo__hidden_write");
      for (const name of defaults) {
        expect(patched.getActiveToolNames(), `expected ${name} active`).to.include(name);
      }
      for (const name of ["bash", "write", "edit"]) {
        expect(patched.getActiveToolNames(), `expected ${name} omitted by defaultTools`).to.not.include(name);
      }
    } finally {
      const runner = (patched as any)._extensionRunner;
      if (runner?.hasHandlers?.("session_shutdown")) {
        await runner.emit({ type: "session_shutdown", reason: "quit" });
      }
      patched.dispose();
    }
  });

  it("honors -builtin:mcp opt-out from settings.json", async function () {
    this.timeout(10_000);
    const agentDir = setupAgentDir({ disableMcp: true });
    const session = await createChild({
      agentDir,
      withBuiltins: true,
      defaultTools: ["read", "codemode", "tool_search"],
    });
    try {
      expect(session.getActiveToolNames()).to.include("tool_search");
      expect(session.getCallableToolNames().some((n) => n.startsWith("mcp__"))).to.equal(false);
    } finally {
      session.dispose();
    }
  });
});
