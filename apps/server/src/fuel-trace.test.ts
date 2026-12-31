/**
 * Where the fuel plan is wrong in synthetic races, and why (PR 94 review).
 *
 * Seeds 5000 to 5999 gave 14 races with a wrong plan at some point: "can
 * finish" without the fuel, or more than half a lap short after adding what
 * was asked. Each is kept below with its cause. They are known uncertainty,
 * not accepted accuracy. A real capture still has to size it (EVA-63).
 *
 * The lap count is checked against `lapsAtThisPace`, which shares no code
 * with the engine. Not checked there: frames under caution, and frames where
 * the leader's distance is missing. Both are counted, so they stay visible.
 *
 * All 1,000 races, about a minute, from `apps/server` after a build. It prints
 * the totals and the seeds:
 *
 *   FUEL_TRACE_FROM=5000 FUEL_TRACE_TO=6000 pnpm exec vitest run --reporter=default src/fuel-trace.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  type Edit,
  EVEN_SPEED_AND_BURN,
  NO_RIVAL_STOPS,
  STEADY_LAPS,
  type Trace,
  traceRace,
} from "./fuel-trace.race-gen.js";

const wrongFrames = (trace: Trace) => trace.falseFinish + trace.short;

/** Without these three, nothing about the race changes after the plan. */
const NOTHING_CHANGES = [NO_RIVAL_STOPS, STEADY_LAPS, EVEN_SPEED_AND_BURN];

const CAUSES: { cause: string; without: Edit; seeds: number[] }[] = [
  {
    cause: "a rival stops later, which moves the finish",
    without: NO_RIVAL_STOPS,
    seeds: [5286, 5320, 5506, 5518, 5769, 5864],
  },
  {
    cause: "lap times vary near a lap boundary",
    without: STEADY_LAPS,
    seeds: [5294, 5505, 5637, 5736, 5887, 5962],
  },
  {
    cause: "speed or burn is uneven around the lap",
    without: EVEN_SPEED_AND_BURN,
    seeds: [5618, 5676],
  },
];

/** Laps of fuel missing at worst, where the card said it can finish. */
const FALSE_FINISH: Record<number, number> = {
  5294: 0.03,
  5320: 0.03,
  5618: 0.31,
  5769: 0.57,
};

describe("the 14 traced races", () => {
  for (const { cause, without, seeds } of CAUSES) {
    it.each(seeds)(`%i: ${cause}`, (seed) => {
      const asRun = traceRace(seed);
      // A race that is no longer wrong is good news. Take it off the list.
      expect(wrongFrames(asRun)).toBeGreaterThan(0);
      expect(asRun.lowByCount).toBe(0);
      expect(asRun.falseFinish > 0).toBe(seed in FALSE_FINISH);
      expect(asRun.worstLaps).toBeLessThan(FALSE_FINISH[seed] ?? 0.8);
      // The card says "Estimated yes" on each of these.
      expect(asRun.unqualified).toBe(0);

      expect(wrongFrames(traceRace(seed, [without]))).toBe(0);
      expect(wrongFrames(traceRace(seed, NOTHING_CHANGES))).toBe(0);
    });
  }
});

const from = Number(process.env.FUEL_TRACE_FROM ?? 5000);
const to = Number(process.env.FUEL_TRACE_TO ?? 5040);

it(`never counts too few laps in races ${from} to ${to - 1}`, () => {
  const total: Record<string, number> = {};
  const wrong: number[] = [];
  const miscounted: number[] = [];
  for (let seed = from; seed < to; seed += 1) {
    const trace = traceRace(seed);
    for (const [name, value] of Object.entries(trace)) {
      total[name] =
        name === "worstLaps"
          ? Math.max(total[name] ?? 0, value)
          : (total[name] ?? 0) + value;
    }
    if (wrongFrames(trace) > 0) {
      wrong.push(seed);
    }
    if (trace.lowByCount > 0) {
      miscounted.push(seed);
    }
  }
  if (process.env.FUEL_TRACE_TO !== undefined) {
    console.info(JSON.stringify({ from, to, total, wrong, miscounted }));
  }
  expect(total.compared).toBeGreaterThan(0);
  expect(miscounted).toEqual([]);
  expect(total.unqualified).toBe(0);
}, 600_000);
