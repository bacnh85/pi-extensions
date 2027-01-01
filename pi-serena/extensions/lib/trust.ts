/**
 * Project trust check matching Pi's ProjectTrustStore and ceulen's settings-io.ts.
 *
 * Reads <agentDir>/trust.json ({ "<path>": true|false }), canonicalizing cwd
 * (preventing symlink escapes under a trusted parent and normalizing
 * /var <-> /private/var) and walking up ancestors. Absent, unreadable, corrupt,
 * or non-object trust.json fails closed (returns false).
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function agentDirs(): string[] {
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  if (override) return [override];
  return [path.join(os.homedir(), ".pi", "agent"), path.join(os.homedir(), ".pi", "agents")];
}

function canonicalizePath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    let cur = resolved;
    const tail: string[] = [];
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(realpathSync(cur), ...tail);
      } catch {
        // continue walking up
      }
    }
  }
}

export function isProjectTrusted(cwd: string, dirs: string[] = agentDirs()): boolean {
  const canonicalCwd = canonicalizePath(cwd);
  for (const dir of dirs) {
    const file = path.join(dir, "trust.json");
    if (!existsSync(file)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return false; // corrupt trust.json -> fail closed
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const data = raw as Record<string, unknown>;
    const normalized = new Map<string, boolean>();
    const canonicalEntries: Array<[string, boolean]> = [];
    for (const [k, v] of Object.entries(data)) {
      if (typeof v !== "boolean") continue;
      const resolved = path.resolve(k);
      const canonical = canonicalizePath(k);
      if (resolved === canonical) {
        canonicalEntries.push([canonical, v]);
      } else {
        const prevR = normalized.get(resolved);
        normalized.set(resolved, prevR === false ? false : v);
        const prevC = normalized.get(canonical);
        normalized.set(canonical, prevC === false ? false : v);
      }
    }
    for (const [canonical, v] of canonicalEntries) {
      normalized.set(canonical, v);
    }
    let current = canonicalCwd;
    for (;;) {
      const v = normalized.get(current);
      if (typeof v === "boolean") return v;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return false;
}
