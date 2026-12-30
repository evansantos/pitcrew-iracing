import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

async function lintText(code, filePath) {
  const eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: resolve(repoRoot, "eslint.config.mjs"),
  });
  const [result] = await eslint.lintText(code, {
    filePath: resolve(repoRoot, filePath),
  });
  return result?.messages ?? [];
}

describe("flat config review rules", () => {
  it("flags the three known bad patterns under eslint.config.mjs", async () => {
    const carIdx = await lintText(
      `
        export function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist === undefined || !Number.isFinite(dist) || dist > 1) {
            return null;
          }
          return wrapChange(prev, dist);
        }
      `,
      "packages/core/src/lap-tracker.ts",
    );
    const strategy = await lintText(
      `
        import { planFuel } from "@pitcrew/core";
        export const plan = planFuel({});
      `,
      "apps/web/lib/strategy.ts",
    );
    const wire = await lintText(
      `
        export function onMessage(event) {
          const input = JSON.parse(event.data);
          return input.payload;
        }
      `,
      "apps/web/lib/live/connection.ts",
    );

    assert.equal(
      carIdx.some((message) => message.ruleId === "pitcrew/guard-car-idx-slot"),
      true,
    );
    assert.equal(
      strategy.some(
        (message) => message.ruleId === "pitcrew/no-web-strategy-math",
      ),
      true,
    );
    assert.equal(
      wire.some((message) => message.ruleId === "pitcrew/require-wire-parse"),
      true,
    );
  });
});
