import rule from "../rules/no-web-strategy-math.js";
import { createTester } from "./helpers.js";

const tester = createTester();

tester.run("no-web-strategy-math", rule, {
  valid: [
    {
      name: "web may format server fields and import types",
      filename: "apps/web/components/live/fuel-card.tsx",
      code: `
        import type { UnitSystem } from "@pitcrew/core";
        export function FuelCard({ litersToAdd }: { litersToAdd: number }) {
          return litersToAdd;
        }
      `,
    },
    {
      name: "web may run lap analysis from core",
      filename: "apps/web/lib/lap-compare.ts",
      code: `
        import { splitLaps, lapDelta, analyzeSectors } from "@pitcrew/core";
        export const x = [splitLaps, lapDelta, analyzeSectors];
      `,
    },
    {
      name: "tests may call the planner to build fixtures",
      filename: "apps/web/components/live/fuel-card.test.tsx",
      code: `
        import { planFuel } from "@pitcrew/core";
        planFuel({});
      `,
    },
    {
      name: "server may call planFuel",
      filename: "apps/server/src/strategy.ts",
      code: `
        import { planFuel, stepRivals } from "@pitcrew/core";
        planFuel({});
        stepRivals({});
      `,
    },
    {
      name: "web .mts may import types from the planner module",
      filename: "apps/web/lib/strategy.mts",
      code: `
        import { type FuelPlan } from "@pitcrew/core/src/fuel-strategy.js";
        export type Plan = FuelPlan;
      `,
    },
  ],
  invalid: [
    {
      name: "PR #32/#34: web production code must not call planFuel",
      filename: "apps/web/components/live/fuel-card.tsx",
      code: `
        import { planFuel } from "@pitcrew/core";
        export const plan = planFuel({});
      `,
      errors: [{ messageId: "banned" }],
    },
    {
      name: "PR #76: web must not run rival analysis",
      filename: "apps/web/lib/live/opponents.ts",
      code: `
        import { stepRivals, rivalReport } from "@pitcrew/core";
        export const report = rivalReport(stepRivals({}, {}), {});
      `,
      errors: [{ messageId: "banned" }, { messageId: "banned" }],
    },
    {
      name: "deep import of the planner module",
      filename: "apps/web/lib/strategy.ts",
      code: `
        import { planFuel } from "@pitcrew/core/src/fuel-strategy.js";
      `,
      errors: [{ messageId: "bannedImport" }, { messageId: "banned" }],
    },
    {
      name: "web .mts production file must not import planFuel",
      filename: "apps/web/lib/strategy.mts",
      code: `
        import { planFuel } from "@pitcrew/core";
        export const plan = planFuel({});
      `,
      errors: [{ messageId: "banned" }],
    },
    {
      name: "web must not re-export planFuel",
      filename: "apps/web/lib/strategy.ts",
      code: `
        export { planFuel } from "@pitcrew/core";
      `,
      errors: [{ messageId: "banned" }],
    },
    {
      name: "namespace import of planFuel is a call",
      filename: "apps/web/lib/strategy.ts",
      code: `
        import * as core from "@pitcrew/core";
        export const plan = core.planFuel({});
      `,
      errors: [{ messageId: "banned" }],
    },
  ],
});
