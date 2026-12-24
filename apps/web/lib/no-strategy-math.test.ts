import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Review check for EVA-31: strategy math stays in `packages/core`. Web code
 * may format a `strategy.recommendation` for display. It must not import the
 * planner or recompute its outputs. Tests may call `planFuel` to build
 * fixtures from the goldens.
 */
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const FORBIDDEN = [
  /\bplanFuel\b/,
  /\bfuel-strategy\b/,
  /\bfuelToFinish/,
  /\blapsOfFuel\b/,
  /\bdryOnLap\b/,
  /\bdryBeforeNextPit\b/,
  /\bfuelToAddLiters\b/,
];

const LEGACY = ["strategy.tsx", "pit-strategy.tsx", "tire-strategy.tsx"];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name === "coverage") {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      found.push(...sourceFiles(path));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name)) {
      continue;
    }
    if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) {
      continue;
    }
    if (name === "test-fixtures.ts") {
      continue;
    }
    found.push(path);
  }
  return found;
}

describe("no strategy math in web code", () => {
  it("does not ship the legacy strategy components", () => {
    const files = sourceFiles(webRoot).map((path) =>
      relative(webRoot, path).replaceAll("\\", "/"),
    );
    for (const name of LEGACY) {
      expect(
        files.some((path) => path.endsWith(`/${name}`) || path === name),
        name,
      ).toBe(false);
    }
  });

  it("does not import the planner or name its computed fields", () => {
    const hits: string[] = [];
    for (const path of sourceFiles(webRoot)) {
      const text = readFileSync(path, "utf8");
      for (const pattern of FORBIDDEN) {
        if (pattern.test(text)) {
          hits.push(`${relative(webRoot, path)} matches ${pattern}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
