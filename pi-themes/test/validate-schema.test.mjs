// Schema parity tests for Pi 1.12 theme.schema.json:
// - additionalProperties: false on root, colors, export
// - optional Pi 1.12 tokens allowed in colors
// - appearance enum ("dark" | "light") and name pattern (^[^/]+$)
// - ColorValue formats: #RGB, #RRGGBB, oklch(...), okhsl(...), 0-255, ""
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const reference = JSON.parse(readFileSync(join(root, "themes", "dark.json"), "utf8"));

function withFixture(theme, fn) {
  const dir = mkdtempSync(join(tmpdir(), "pi-themes-schema-"));
  writeFileSync(join(dir, "fixture.json"), JSON.stringify(theme));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function runValidator(fixtureDir) {
  try {
    execFileSync(process.execPath, [join(root, "scripts", "validate-themes.mjs"), fixtureDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stderr: "" };
  } catch (e) {
    return { code: e.status ?? 1, stderr: e.stderr ?? "" };
  }
}

function baseTheme(overrides = {}) {
  return {
    $schema: "https://pi.dev/schemas/theme.schema.json",
    name: "fixture",
    appearance: "dark",
    vars: { ...reference.vars },
    colors: { ...reference.colors },
    export: { ...reference.export },
    ...overrides,
  };
}

test("Pi 1.12 optional color tokens pass validation", () => {
  const theme = baseTheme({
    colors: {
      ...reference.colors,
      scrollbarTrack: "#111111",
      scrollbarThumb: "#abc",
      searchMatchBg: "oklch(0.75 0.12 240)",
      searchMatchText: "okhsl(210deg 80% 90%)",
      thinkingMax: 201,
    },
  });
  withFixture(theme, (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 0, r.stderr);
  });
});

test("appearance dark and light both pass validation", () => {
  for (const appearance of ["dark", "light"]) {
    withFixture(baseTheme({ appearance }), (dir) => {
      const r = runValidator(dir);
      assert.equal(r.code, 0, `${appearance}: ${r.stderr}`);
    });
  }
});

test("ColorValue accepts #RGB, oklch, okhsl, 0, 255, and empty string", () => {
  const theme = baseTheme({
    vars: {
      shortHex: "#0af",
      oklchPct: "oklch(62.5% 0.15 30deg)",
      okhslRaw: "okhsl(120 0.5 0.4)",
      ansiMin: 0,
      ansiMax: 255,
      termDefault: "",
    },
    colors: {
      ...reference.colors,
      accent: "shortHex",
      border: "oklchPct",
      borderAccent: "okhslRaw",
      muted: "ansiMin",
      dim: "ansiMax",
      text: "termDefault",
      thinkingText: "#fff",
      success: "oklch(0.7 0.18 145)",
      error: "okhsl(10 90% 60%)",
      warning: "",
      borderMuted: 236,
      selectedBg: 0,
      userMessageBg: "#131924",
      userMessageText: "termDefault",
      customMessageBg: "#131924",
      customMessageText: "termDefault",
      customMessageLabel: "shortHex",
      toolPendingBg: 233,
      toolSuccessBg: 234,
      toolErrorBg: 236,
      toolTitle: "shortHex",
      toolOutput: "termDefault",
      mdHeading: "oklchPct",
      mdLink: "shortHex",
      mdLinkUrl: "ansiMin",
      mdCode: "okhslRaw",
      mdCodeBlock: "termDefault",
      mdCodeBlockBorder: "ansiMax",
      mdQuote: "ansiMin",
      mdQuoteBorder: "ansiMax",
      mdHr: "ansiMax",
      mdListBullet: "oklchPct",
      toolDiffAdded: "oklch(0.7 0.18 145)",
      toolDiffRemoved: "okhsl(10 90% 60%)",
      toolDiffContext: "ansiMin",
      syntaxComment: "ansiMin",
      syntaxKeyword: "oklchPct",
      syntaxFunction: "#fb4",
      syntaxVariable: "termDefault",
      syntaxString: "oklch(0.7 0.18 145)",
      syntaxNumber: "okhslRaw",
      syntaxType: "shortHex",
      syntaxOperator: "oklchPct",
      syntaxPunctuation: "ansiMin",
      thinkingOff: "ansiMax",
      thinkingMinimal: "ansiMin",
      thinkingLow: "shortHex",
      thinkingMedium: "oklchPct",
      thinkingHigh: "okhslRaw",
      thinkingXhigh: "oklchPct",
      bashMode: "oklchPct",
    },
    export: {
      pageBg: "#000",
      cardBg: "oklch(0.2 0.01 250)",
      infoBg: "okhsl(240 20% 15%)",
    },
  });
  withFixture(theme, (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 0, r.stderr);
  });
});

test("unknown root key fails validation naming the key", () => {
  withFixture(baseTheme({ extraRootProp: true }), (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /extraRootProp/);
  });
});

test("unknown colors key fails validation naming the key", () => {
  withFixture(baseTheme({ colors: { ...reference.colors, notARealToken: "#fff" } }), (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /notARealToken/);
  });
});

test("unknown export key fails validation naming the key", () => {
  withFixture(baseTheme({ export: { ...reference.export, sidebarBg: "#000" } }), (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /sidebarBg/);
  });
});

test("invalid appearance value fails validation", () => {
  withFixture(baseTheme({ appearance: "sepia" }), (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /appearance/);
  });
});

test("theme name containing '/' fails validation", () => {
  withFixture(baseTheme({ name: "bad/name" }), (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /name/);
  });
});

test("invalid color formats (#1234, bad oklch, non-integer number) fail validation", () => {
  for (const [label, val] of [
    ["4-digit hex", "#1234"],
    ["oklch out-of-range lightness", "oklch(1.5 0.1 120)"],
    ["okhsl out-of-range saturation", "okhsl(120 150% 50%)"],
    ["fractional ansi index", 12.5],
  ]) {
    withFixture(baseTheme({ vars: { bad: val } }), (dir) => {
      const r = runValidator(dir);
      assert.equal(r.code, 1, `expected failure for ${label}`);
      assert.match(r.stderr, /vars\.bad/);
    });
  }
});

test("non-string $schema fails validation", () => {
  withFixture(baseTheme({ $schema: 123 }), (dir) => {
    const r = runValidator(dir);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /\$schema/);
  });
});
