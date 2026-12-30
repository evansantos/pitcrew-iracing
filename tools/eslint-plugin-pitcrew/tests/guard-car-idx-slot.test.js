import rule from "../rules/guard-car-idx-slot.js";
import { createTester } from "./helpers.js";

const tester = createTester();

const POLARITY_OPS = ["===", "!==", "==", "!=", "<", ">", "<=", ">="];
const POLARITY_LITS = [-1, 0, 1];
const POLARITY_SHAPES = [
  [
    "early exit on cond",
    (cond) =>
      `if (dist === undefined || ${cond}) return null; return wrapChange(prev, dist);`,
  ],
  [
    "use when cond",
    (cond) =>
      `if (dist !== undefined && ${cond}) return wrapChange(prev, dist); return null;`,
  ],
  [
    "use when !cond",
    (cond) =>
      `if (dist !== undefined && !(${cond})) return wrapChange(prev, dist); return null;`,
  ],
  [
    "early exit on !cond",
    (cond) =>
      `if (dist === undefined || !(${cond})) return null; return wrapChange(prev, dist);`,
  ],
  [
    "ternary use when cond",
    (cond) =>
      `return dist !== undefined && (${cond}) ? wrapChange(prev, dist) : null;`,
  ],
  [
    "ternary use when !cond",
    (cond) =>
      `return dist !== undefined && (${cond}) ? null : wrapChange(prev, dist);`,
  ],
  [
    "ternary early exit on cond",
    (cond) =>
      `if (dist === undefined) return null; return (${cond}) ? null : wrapChange(prev, dist);`,
  ],
  [
    "ternary early exit on !cond",
    (cond) =>
      `if (dist === undefined) return null; return !(${cond}) ? null : wrapChange(prev, dist);`,
  ],
];

function slotReachesUse(body, dist) {
  let hit = false;
  const wrapChange = (_prev, value) => {
    hit = true;
    return value;
  };
  new Function("prev", "dist", "wrapChange", "fallback", body)(
    0,
    dist,
    wrapChange,
    true,
  );
  return hit;
}

function polarityTableInvalid() {
  const cases = [];
  for (const op of POLARITY_OPS) {
    for (const lit of POLARITY_LITS) {
      for (const side of ["left", "right"]) {
        const cond =
          side === "left" ? `dist ${op} ${lit}` : `${lit} ${op} dist`;
        for (const [shape, make] of POLARITY_SHAPES) {
          const body = make(cond);
          if (!slotReachesUse(body, -1)) {
            continue;
          }
          cases.push({
            name: `polarity unsafe: ${shape} with ${cond}`,
            filename: "packages/core/src/lap-tracker.ts",
            code: `
              function carCrossed(prev, frame, i) {
                const dist = frame.CarIdxLapDistPct?.[i];
                ${body}
              }
            `,
            errors: [{ messageId: "unguarded" }],
          });
        }
      }
    }
  }
  return cases;
}

tester.run("guard-car-idx-slot", rule, {
  valid: [
    {
      name: "missing index and -1 are both rejected before use",
      filename: "packages/core/src/rivals.ts",
      code: `
        function step(frame, idx) {
          const raw = frame.CarIdxLapDistPct[idx];
          if (raw === undefined || !Number.isFinite(raw) || raw < 0 || raw > 1) {
            return null;
          }
          return raw;
        }
      `,
    },
    {
      name: "validLapDist guards a leader sample",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function leaderDist(frame, leaderCarIdx) {
          const leaderDist = frame.CarIdxLapDistPct?.[leaderCarIdx];
          if (
            leaderDist === undefined ||
            !(Number.isFinite(leaderDist) && leaderDist >= 0 && leaderDist <= 1)
          ) {
            return null;
          }
          return leaderDist;
        }
      `,
    },
    {
      name: "optional chaining compared only for a missing index",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function missing(frame, leader) {
          if (leader < 0 || frame.CarIdxLapDistPct?.[leader] === undefined) {
            return true;
          }
          return false;
        }
      `,
    },
    {
      name: "LastLapTime empty slot is rejected with > 0",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sdkLast(frame, leaderCarIdx) {
          const sdkLast = frame.CarIdxLastLapTime?.[leaderCarIdx];
          if (sdkLast !== undefined && Number.isFinite(sdkLast) && sdkLast > 0) {
            return sdkLast;
          }
          return null;
        }
      `,
    },
    {
      name: "LapCompleted -1 is treated as missing",
      filename: "packages/core/src/rivals.ts",
      code: `
        function sdkCount(frame, idx) {
          const sdk = frame.CarIdxLapCompleted?.[idx];
          const sdkCount =
            sdk !== undefined && Number.isInteger(sdk) && sdk >= 0 ? sdk : null;
          return sdkCount;
        }
      `,
    },
    {
      name: "map callback guards the slot with validLapDist",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function updateCars(frame) {
          const dists = frame.CarIdxLapDistPct;
          if (dists === undefined) return [];
          return dists.map((dist) => {
            if (!validLapDist(dist)) return null;
            return dist;
          });
        }
      `,
    },
    {
      name: "tests may read fixture slots directly",
      filename: "packages/core/src/rivals.test.ts",
      code: `
        const p0 = f.CarIdxPosition[0] ?? 0;
        const d0 = f.CarIdxLapDistPct[0] ?? 0;
      `,
    },
    {
      name: "aliased array slot is guarded with a lower bound",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function leaderDist(frame, leaderCarIdx) {
          const dists = frame.CarIdxLapDistPct;
          const dist = dists?.[leaderCarIdx];
          if (dist === undefined || dist < 0 || dist > 1) {
            return null;
          }
          return dist;
        }
      `,
    },
    {
      name: "explicit -1 check guards a slot",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          if (dist === undefined || dist === -1) {
            return null;
          }
          return dist;
        }
      `,
    },
    {
      name: "nested shadowing of ordinary arrays must not crash or flag",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function f() {
          const outer = [1];
          {
            const inner = outer;
            {
              const outer = inner;
              return outer[0];
            }
          }
        }
      `,
    },
    {
      name: "inner name that hides a telemetry alias is not a slot read",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame) {
          const arr = frame.CarIdxLapDistPct;
          {
            const arr = [1];
            return arr[0];
          }
        }
      `,
    },
    {
      name: "early return on dist < -0.5 still rejects -1",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          if (dist === undefined || dist < -0.5) {
            return null;
          }
          return dist;
        }
      `,
    },
    {
      name: "negated >= 0 early return rejects -1",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          if (dist === undefined || !(dist >= 0)) {
            return null;
          }
          return dist;
        }
      `,
    },
    {
      name: "use only inside dist >= 0 branch",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          if (dist !== undefined && dist >= 0) {
            return dist;
          }
          return null;
        }
      `,
    },
    {
      name: "early return on dist <= -1 rejects the empty slot",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          if (dist === undefined || dist <= -1) {
            return null;
          }
          return dist;
        }
      `,
    },
    {
      name: "use only under dist >= 0 &&",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          return dist !== undefined && dist >= 0 && dist;
        }
      `,
    },
    {
      name: "use only under dist > 0 &&",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample(frame, idx) {
          const dist = frame.CarIdxLapDistPct[idx];
          return dist !== undefined && dist > 0 && dist;
        }
      `,
    },
    {
      name: "guarded destructured telemetry parameter",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function sample({ CarIdxLapDistPct }, i) {
          const dist = CarIdxLapDistPct[i];
          if (dist === undefined || dist < 0) {
            return null;
          }
          return dist;
        }
      `,
    },
  ],
  invalid: [
    {
      name: "PR #43: finite check without a -1 guard, then wrapChange",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(cars, frame, carIdx) {
          const previous = cars[carIdx]?.lastDist;
          const dist = frame.CarIdxLapDistPct?.[carIdx];
          if (
            previous === null ||
            previous === undefined ||
            dist === undefined ||
            !Number.isFinite(dist)
          ) {
            return false;
          }
          return wrapChange(previous, dist) === 1;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "direct numeric use of a CarIdxLapDistPct slot",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function jump(frame, leader) {
          return wrapChange(0.9, frame.CarIdxLapDistPct[leader]);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "LastLapTime used without rejecting -1",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function pace(frame, leaderCarIdx) {
          const sdkLast = frame.CarIdxLastLapTime?.[leaderCarIdx];
          return sdkLast ?? 0;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "map over distances without guarding -1",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function clocks(frame) {
          return frame.CarIdxLapDistPct.map((dist) => dist + 1);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "MCP: upper-bound-only check still lets -1 reach wrapChange",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist === undefined || !Number.isFinite(dist) || dist > 1) {
            return null;
          }
          return wrapChange(prev, dist);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "indexed read through an aliased CarIdx array",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function jump(frame, i) {
          const arr = frame.CarIdxLapDistPct;
          return wrapChange(0.9, arr[i]);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "early return on dist < -2 still lets -1 through",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist === undefined || dist < -2) {
            return null;
          }
          return wrapChange(prev, dist);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "early return on dist <= -2 still lets -1 through",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist === undefined || dist <= -2) {
            return null;
          }
          return wrapChange(prev, dist);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "early return on dist < -1 still lets -1 through",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist === undefined || dist < -1) {
            return null;
          }
          return wrapChange(prev, dist);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "negated lower bound does not guard the fallthrough use",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist === undefined || !(dist < 0)) return null;
          return wrapChange(prev, dist);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "or-fallback around >= 0 still uses -1",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          if (dist !== undefined && (dist >= 0 || fallback)) {
            return wrapChange(prev, dist);
          }
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "ternary that uses the slot on the unsafe branch",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function carCrossed(prev, frame, i) {
          const dist = frame.CarIdxLapDistPct?.[i];
          return dist !== undefined && dist >= 0 ? null : wrapChange(prev, dist);
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "destructured telemetry parameter keeps the array name",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function f({ CarIdxLapDistPct }, i) {
          return CarIdxLapDistPct[i] + 1;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "renamed destructured telemetry parameter",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function f({ CarIdxLapDistPct: dists }, i) {
          return dists[i] + 1;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "nested destructured telemetry parameter",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function f({ frame: { CarIdxLapDistPct } }, i) {
          return CarIdxLapDistPct[i] + 1;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "defaulted destructured telemetry parameter",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function f({ CarIdxLapDistPct = [] }, i) {
          return CarIdxLapDistPct[i] + 1;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    {
      name: "renamed defaulted destructured telemetry parameter",
      filename: "packages/core/src/lap-tracker.ts",
      code: `
        function f({ CarIdxLapDistPct: dists = [] }, i) {
          return dists[i] + 1;
        }
      `,
      errors: [{ messageId: "unguarded" }],
    },
    ...polarityTableInvalid(),
  ],
});
