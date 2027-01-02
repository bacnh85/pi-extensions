/// Regression tests for native Pi SDK built-in extensions (`codemode`,
/// `tool-search`, `mcp`), fail-closed project trust, `--no-mcp` / `-builtin:mcp`
/// opt-outs, and host `defaultTools` forwarding in inbound A2A child sessions.
import { describe, it, afterEach } from "mocha";
import { expect } from "chai";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as sdk from "@earendil-works/pi-coding-agent";
import { makeTempDir } from "./tmp.js";
import { childBuiltinExtensionFactories, createChildSessionManagers } from "../index.js";

describe("childBuiltinExtensionFactories & createChildSessionManagers", () => {
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function writeMcpFixture(dir: string, toolName: string, sentinelPath?: string): string {
    const fixture = join(dir, `mcp-fixture-${toolName}.mjs`);
    writeFileSync(
      fixture,
      [
        'import { createInterface } from "node:readline";',
        ...(sentinelPath
          ? [
              'import { writeFileSync } from "node:fs";',
              `writeFileSync(${JSON.stringify(sentinelPath)}, "started");`,
            ]
          : []),
        `const tools = [`,
        `  { name: ${JSON.stringify(toolName)}, description: "read fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },`,
        `  { name: "hidden_write", description: "write fixture", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: false } },`,
        `];`,
        'for await (const line of createInterface({ input: process.stdin })) {',
        "  const m = JSON.parse(line);",
        "  if (m.id === undefined) continue;",
        "  let result = {};",
        '  if (m.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };',
        '  else if (m.method === "tools/list") result = { tools };',
        '  else if (m.method === "tools/call") result = { content: [{ type: "text", text: "ok" }] };',
        '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");',
        "}",
      ].join("\n"),
    );
    return fixture;
  }

  function setupEnv(opts: { disableMcp?: boolean; projectMcp?: boolean } = {}) {
    const root = makeTempDir("pi-a2a-builtins-");
    tempDirs.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const userFixture = writeMcpFixture(root, "allowed_read");
    writeFileSync(
      join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          demo: {
            command: process.execPath,
            args: [userFixture],
            exposure: "hidden",
            toolExposure: { allowed_read: "codemode" },
          },
        },
      }),
    );
    chmodSync(join(agentDir, "mcp.json"), 0o600);
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        enableInstallTelemetry: false,
        extensions: opts.disableMcp ? ["-builtin:mcp"] : [],
      }),
    );

    let projectSentinel: string | undefined;
    if (opts.projectMcp) {
      projectSentinel = join(root, "project-mcp-started");
      const projectFixture = writeMcpFixture(root, "project_read", projectSentinel);
      mkdirSync(join(cwd, ".pi"), { recursive: true });
      writeFileSync(
        join(cwd, ".pi", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            repo: {
              command: process.execPath,
              args: [projectFixture],
              exposure: "hidden",
              toolExposure: { project_read: "codemode" },
            },
          },
        }),
      );
      chmodSync(join(cwd, ".pi", "mcp.json"), 0o600);
    }

    return { agentDir, cwd, projectSentinel };
  }

  async function shutdownSession(session: sdk.AgentSession) {
    if (session.extensionRunner?.hasHandlers("session_shutdown")) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
    session.dispose();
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

  it("exposes native MCP/codemode/tool_search and preserves defaultTools via production initializer", async function () {
    this.timeout(15_000);
    const { agentDir, cwd } = setupEnv();
    process.env.PI_CODING_AGENT_DIR = agentDir;

    // Baseline without built-in factories reproduces the missing MCP / tool_search bug.
    const baselineLoader = new sdk.DefaultResourceLoader({ cwd, agentDir });
    await baselineLoader.reload({ resolveProjectTrust: async () => false });
    const { session: baseline } = await sdk.createAgentSession({
      cwd,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager: sdk.SettingsManager.inMemory(
        { compaction: { enabled: true, keepRecentTokens: 20_000 } },
        { projectTrusted: false },
      ),
      resourceLoader: baselineLoader,
    });
    await baseline.bindExtensions({ mode: "print" });
    try {
      expect(baselineLoader.getExtensions().extensions.map((e) => e.path)).to.not.include("builtin:mcp");
      expect(baseline.getActiveToolNames()).to.not.include("tool_search");
    } finally {
      await shutdownSession(baseline);
    }

    const defaults = ["read", "codemode", "tool_search"];
    const { settingsManager, resourceLoader } = await createChildSessionManagers(sdk, {
      cwd,
      agentDir,
      keepRecentTokens: 20_000,
      projectTrusted: false,
      defaultTools: defaults,
      argv: [],
    });
    expect(settingsManager.isProjectTrusted()).to.equal(false);
    expect(resourceLoader.getExtensions().extensions.map((e) => e.path)).to.include.members([
      "builtin:codemode",
      "builtin:tool-search",
      "builtin:mcp",
    ]);

    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager,
      resourceLoader,
    });
    await session.bindExtensions({ mode: "print" });
    try {
      const deadline = Date.now() + 10_000;
      while (!session.getCallableToolNames().includes("mcp__demo__allowed_read") && Date.now() < deadline) {
        await delay(25);
      }
      expect(session.getCallableToolNames()).to.include("mcp__demo__allowed_read");
      expect(session.getCallableToolNames()).to.not.include("mcp__demo__hidden_write");
      for (const name of defaults) {
        expect(session.getActiveToolNames(), `expected ${name} active`).to.include(name);
      }
      for (const name of ["bash", "write", "edit"]) {
        expect(session.getActiveToolNames(), `expected ${name} omitted by defaultTools`).to.not.include(name);
      }
    } finally {
      await shutdownSession(session);
    }
  });

  it("never starts project-local .pi/mcp.json stdio servers when projectTrusted is false, and allows them when true", async function () {
    this.timeout(15_000);
    const { agentDir, cwd, projectSentinel } = setupEnv({ projectMcp: true });
    process.env.PI_CODING_AGENT_DIR = agentDir;

    const untrusted = await createChildSessionManagers(sdk, {
      cwd,
      agentDir,
      keepRecentTokens: 20_000,
      projectTrusted: false,
      defaultTools: ["read", "codemode", "tool_search"],
      argv: [],
    });
    expect(untrusted.settingsManager.isProjectTrusted()).to.equal(false);
    const { session: untrustedSession } = await sdk.createAgentSession({
      cwd,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager: untrusted.settingsManager,
      resourceLoader: untrusted.resourceLoader,
    });
    await untrustedSession.bindExtensions({ mode: "print" });
    try {
      // Wait for user-level MCP server to connect so async MCP startup has definitely run.
      const deadline = Date.now() + 10_000;
      while (!untrustedSession.getCallableToolNames().includes("mcp__demo__allowed_read") && Date.now() < deadline) {
        await delay(25);
      }
      expect(untrustedSession.getCallableToolNames()).to.include("mcp__demo__allowed_read");
      expect(untrustedSession.getCallableToolNames()).to.not.include("mcp__repo__project_read");
      expect(existsSync(projectSentinel!), "untrusted project stdio command must not execute").to.equal(false);
    } finally {
      await shutdownSession(untrustedSession);
    }

    const trusted = await createChildSessionManagers(sdk, {
      cwd,
      agentDir,
      keepRecentTokens: 20_000,
      projectTrusted: true,
      defaultTools: ["read", "codemode", "tool_search"],
      argv: [],
    });
    expect(trusted.settingsManager.isProjectTrusted()).to.equal(true);
    const { session: trustedSession } = await sdk.createAgentSession({
      cwd,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      settingsManager: trusted.settingsManager,
      resourceLoader: trusted.resourceLoader,
    });
    await trustedSession.bindExtensions({ mode: "print" });
    try {
      const deadline = Date.now() + 10_000;
      while (!trustedSession.getCallableToolNames().includes("mcp__repo__project_read") && Date.now() < deadline) {
        await delay(25);
      }
      expect(trustedSession.getCallableToolNames()).to.include("mcp__repo__project_read");
      expect(existsSync(projectSentinel!)).to.equal(true);
    } finally {
      await shutdownSession(trustedSession);
    }
  });

  it("excludes builtin:mcp when opted out via settings.json (-builtin:mcp) or host CLI (--no-mcp)", async function () {
    this.timeout(10_000);
    const fromSettings = setupEnv({ disableMcp: true });
    process.env.PI_CODING_AGENT_DIR = fromSettings.agentDir;
    const settingsInit = await createChildSessionManagers(sdk, {
      cwd: fromSettings.cwd,
      agentDir: fromSettings.agentDir,
      keepRecentTokens: 20_000,
      projectTrusted: false,
      argv: [],
    });
    const settingsPaths = settingsInit.resourceLoader.getExtensions().extensions.map((e) => e.path);
    expect(settingsPaths).to.include("builtin:tool-search");
    expect(settingsPaths).to.not.include("builtin:mcp");

    const fromCli = setupEnv();
    process.env.PI_CODING_AGENT_DIR = fromCli.agentDir;
    const cliInit = await createChildSessionManagers(sdk, {
      cwd: fromCli.cwd,
      agentDir: fromCli.agentDir,
      keepRecentTokens: 20_000,
      projectTrusted: false,
      argv: ["--mode", "rpc", "--no-mcp"],
    });
    const cliPaths = cliInit.resourceLoader.getExtensions().extensions.map((e) => e.path);
    expect(cliPaths).to.include("builtin:tool-search");
    expect(cliPaths).to.not.include("builtin:mcp");
  });
});
