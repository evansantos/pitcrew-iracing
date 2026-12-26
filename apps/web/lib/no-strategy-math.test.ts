import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Review check for EVA-31 and EVA-54: strategy math stays in `packages/core`
 * and runs on the server. Web code may format any field the server sends in
 * `strategy.recommendation`, including ones named like the planner's outputs
 * (`fuelToFinishLiters`, `dryOnLap`, `stops`). What it may not do is call the
 * planner. Tests may call `planFuel` to build fixtures from the goldens.
 */
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Strategy functions exported by `@pitcrew/core`. Web code must not use them. */
const PLANNER_EXPORTS = ["planFuel", "playerLapsToFlag", "timedRaceEndSeconds"];

const LEGACY = ["strategy.tsx", "pit-strategy.tsx", "tire-strategy.tsx"];

/** Why a source file breaks the rule, or an empty list when it doesn't. */
function plannerUses(source: string): string[] {
  const found: string[] = [];
  for (const name of PLANNER_EXPORTS) {
    if (new RegExp(`\\b${name}\\b`).test(source)) {
      found.push(`uses ${name}`);
    }
  }
  // A deep import reaches the planner module without naming a function.
  if (/["'][^"']*fuel-strategy(\.js)?["']/.test(source)) {
    found.push("imports the fuel-strategy module");
  }
  return found;
}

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

describe("plannerUses", () => {
  it("allows rendering server fields named like the planner's outputs", () => {
    const card = `
      import type { StrategyPayload } from "@pitcrew/protocol";
      export function Row({ fuel }: { fuel: StrategyPayload["fuel"] }) {
        return [fuel.fuelToFinishLiters, fuel.dryOnLap, fuel.stops?.length];
      }
    `;
    expect(plannerUses(card)).toEqual([]);
  });

  it("catches a planner import from core", () => {
    const source = `import { planFuel, type UnitSystem } from "@pitcrew/core";`;
    expect(plannerUses(source)).toEqual(["uses planFuel"]);
  });

  it("catches the timed-race helpers", () => {
    const source = `
      import {
        playerLapsToFlag,
        timedRaceEndSeconds,
      } from "@pitcrew/core";
    `;
    expect(plannerUses(source)).toEqual([
      "uses playerLapsToFlag",
      "uses timedRaceEndSeconds",
    ]);
  });

  it("catches a deep import of the planner module", () => {
    expect(
      plannerUses(
        `import * as fuel from "@pitcrew/core/src/fuel-strategy.js";`,
      ),
    ).toEqual(["imports the fuel-strategy module"]);
  });
});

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

  it("does not call the planner", () => {
    const hits: string[] = [];
    for (const path of sourceFiles(webRoot)) {
      for (const reason of plannerUses(readFileSync(path, "utf8"))) {
        hits.push(`${relative(webRoot, path)} ${reason}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
