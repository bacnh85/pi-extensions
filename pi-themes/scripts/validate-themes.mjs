// Validates every themes/*.json against Pi 1.12's theme.schema.json contract:
// strict keys (additionalProperties: false on root, colors, export), required
// color-token parity with dark.json plus Pi 1.12 optional tokens, valid name
// and appearance metadata, and ColorValue checks (#RGB, #RRGGBB, oklch, okhsl,
// 0-255 integer, "", or var ref in colors/export).
// Usage: node scripts/validate-themes.mjs [dir]   (dir defaults to ./themes)
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[2]
  ?? join(dirname(dirname(fileURLToPath(import.meta.url))), "themes");
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
if (files.length === 0) {
  console.error(`no theme files found in ${dir}`);
  process.exit(1);
}

// Reference token set comes from this package's themes/dark.json, regardless
// of which dir is being validated, so alternate dirs can be checked too.
let reference;
try {
  reference = JSON.parse(
    readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), "themes", "dark.json"), "utf8"),
  );
} catch (e) {
  console.error(`reference themes/dark.json is not valid JSON: ${e.message}`);
  process.exit(1);
}

const ALLOWED_ROOT_KEYS = new Set(["$schema", "name", "appearance", "vars", "colors", "export"]);
const OPTIONAL_COLOR_KEYS = new Set([
  "scrollbarTrack",
  "scrollbarThumb",
  "searchMatchBg",
  "searchMatchText",
  "thinkingMax",
]);
const ALLOWED_APPEARANCES = new Set(["dark", "light"]);
const ALLOWED_EXPORT_KEYS = new Set(["pageBg", "cardBg", "infoBg"]);

const requiredColors = Object.keys(reference.colors).sort();
const allowedColors = new Set([...requiredColors, ...OPTIONAL_COLOR_KEYS]);
const requiredExport = Object.keys(reference.export ?? {}).sort();

// Match @earendil-works/pi-tui parseColor() syntax and channel bounds.
const NUMBER_PATTERN = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?`;
const HEX_PATTERN = /^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
const OKLCH_PATTERN = new RegExp(`^oklch\\(\\s*(${NUMBER_PATTERN})(%)?\\s+(${NUMBER_PATTERN})\\s+(${NUMBER_PATTERN})(?:deg)?\\s*\\)$`, "i");
const OKHSL_PATTERN = new RegExp(`^okhsl\\(\\s*(${NUMBER_PATTERN})(?:deg)?\\s+(${NUMBER_PATTERN})(%)?\\s+(${NUMBER_PATTERN})(%)?\\s*\\)$`, "i");

function isLiteralColorValue(v) {
  if (typeof v === "number") return Number.isInteger(v) && v >= 0 && v <= 255;
  if (typeof v !== "string") return false;
  if (v === "" || HEX_PATTERN.test(v)) return true;
  const oklch = OKLCH_PATTERN.exec(v);
  if (oklch) {
    const l = Number.parseFloat(oklch[1]) / (oklch[2] ? 100 : 1);
    const c = Number.parseFloat(oklch[3]);
    const h = Number.parseFloat(oklch[4]);
    return Number.isFinite(l) && l >= 0 && l <= 1 && Number.isFinite(c) && c >= 0 && Number.isFinite(h);
  }
  const okhsl = OKHSL_PATTERN.exec(v);
  if (okhsl) {
    const h = Number.parseFloat(okhsl[1]);
    const s = Number.parseFloat(okhsl[2]) / (okhsl[3] ? 100 : 1);
    const l = Number.parseFloat(okhsl[4]) / (okhsl[5] ? 100 : 1);
    return Number.isFinite(h) && Number.isFinite(s) && s >= 0 && s <= 1 && Number.isFinite(l) && l >= 0 && l <= 1;
  }
  return false;
}

const isColorValue = (v, vars) => isLiteralColorValue(v) || (typeof v === "string" && vars.has(v));

let failed = false;
const names = new Set();

for (const file of files) {
  let theme;
  try {
    theme = JSON.parse(readFileSync(join(dir, file), "utf8"));
  } catch (e) {
    console.error(`${file}: not valid JSON: ${e.message}`);
    failed = true;
    continue;
  }
  const fail = (msg) => {
    console.error(`${file}: ${msg}`);
    failed = true;
  };

  if (!theme || typeof theme !== "object" || Array.isArray(theme)) {
    fail("theme must be a JSON object");
    continue;
  }

  const extraRoot = Object.keys(theme).filter((k) => !ALLOWED_ROOT_KEYS.has(k)).sort();
  if (extraRoot.length) fail(`unknown root keys: ${extraRoot.join(", ")}`);

  if ("$schema" in theme && typeof theme.$schema !== "string") {
    fail("$schema must be a string");
  }

  if (typeof theme.name !== "string" || theme.name.length === 0) fail("missing name");
  else if (theme.name.includes("/")) fail(`invalid name ${JSON.stringify(theme.name)} (must not contain '/')`);
  else if (names.has(theme.name)) fail(`duplicate theme name: ${theme.name}`);
  else names.add(theme.name);

  if ("appearance" in theme && !ALLOWED_APPEARANCES.has(theme.appearance)) {
    fail(`invalid appearance ${JSON.stringify(theme.appearance)} (expected "dark" or "light")`);
  }

  if (!theme.colors || typeof theme.colors !== "object" || Array.isArray(theme.colors)) {
    fail("missing colors object");
    continue;
  }
  const keys = Object.keys(theme.colors).sort();
  const missing = requiredColors.filter((k) => !keys.includes(k));
  const extra = keys.filter((k) => !allowedColors.has(k));
  if (missing.length) fail(`missing required tokens: ${missing.join(", ")}`);
  if (extra.length) fail(`unknown tokens: ${extra.join(", ")}`);

  if ("export" in theme && (!theme.export || typeof theme.export !== "object" || Array.isArray(theme.export))) {
    fail("export must be an object");
  } else {
    const exportKeys = Object.keys(theme.export ?? {}).sort();
    const exportMissing = requiredExport.filter((k) => !exportKeys.includes(k));
    const exportExtra = exportKeys.filter((k) => !ALLOWED_EXPORT_KEYS.has(k));
    if (exportMissing.length) fail(`missing required export tokens: ${exportMissing.join(", ")}`);
    if (exportExtra.length) fail(`unknown export tokens: ${exportExtra.join(", ")}`);
  }

  if ("vars" in theme && (!theme.vars || typeof theme.vars !== "object" || Array.isArray(theme.vars))) {
    fail("vars must be an object");
  }
  const varsObj = theme.vars && typeof theme.vars === "object" && !Array.isArray(theme.vars) ? theme.vars : {};
  const vars = new Set(Object.keys(varsObj));
  // Vars carry literal values — a var referencing another var is circular,
  // and non-color junk ("red", 999) must not slip through keys-only validation.
  for (const [name, value] of Object.entries(varsObj)) {
    if (typeof value === "string" && vars.has(value)) {
      fail(`vars.${name}: var-to-var reference ${JSON.stringify(value)} — vars must carry literal values`);
    } else if (!isLiteralColorValue(value)) {
      fail(`vars.${name}: invalid value ${JSON.stringify(value)} (expected #RGB/#RRGGBB, oklch(...), okhsl(...), integer 0-255, or "" for terminal default)`);
    }
  }
  for (const [token, value] of Object.entries(theme.colors)) {
    if (!isColorValue(value, vars)) {
      fail(`colors.${token}: unresolved value ${JSON.stringify(value)}`);
    }
  }
  if (theme.export && typeof theme.export === "object" && !Array.isArray(theme.export)) {
    for (const [token, value] of Object.entries(theme.export)) {
      if (!isColorValue(value, vars)) {
        fail(`export.${token}: unresolved value ${JSON.stringify(value)}`);
      }
    }
  }
}

if (failed) process.exit(1);
console.log(`validated ${files.length} themes: schema keys, token parity, names, appearance, var refs OK`);
