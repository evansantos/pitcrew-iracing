/**
 * Property: timing-loop gaps match the physics for random constant-pace
 * races, including cars two or more laps apart (EVA-19).
 *
 * With `CarIdxLapCompleted` every case is checked. Without it the lap count
 * is inferred from overall position order at first sight, which is exact
 * only when each car starts less than a lap behind the car directly ahead
 * of it in position order. The generator keeps that gap between 0.02 and
 * 0.45 laps, so the field still spans several laps end to end.
 *
 * The third case sends `CarIdxPosition` as standings at the line, which
 * lag passes made since. With lap times from 20 to 40 s, many fields start
 * with cars shown behind cars they have passed, so inference puts them a
 * lap down. Every check there starts once each car has crossed the line
 * and `POSITION_SETTLE_S` has passed: by then every count has recovered.
 *
 * The fourth case drops every frame in one to three windows of 2.2 to 8 s
 * (holes), at least 4 s apart: under half a lap even at 20 s laps, so a
 * hole hides no line crossing from the wrap count. A marker crossed
 * between two frames more than
 * `MAX_SAMPLE_GAP_S` apart has no time, so the expected gap walks back
 * from the latest marker of the car behind, over markers it timed, to the
 * latest one the car ahead timed too; it is null if that walk meets a
 * marker the car behind crossed in a hole.
 *
 *   FC_SEED=7 FC_NUM_RUNS=200 pnpm --filter @pitcrew/core exec vitest run src/rivals.property.test.ts
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HISTORY_LAPS,
  initialRivalState,
  MARKERS_PER_LAP,
  MAX_SAMPLE_GAP_S,
  POSITION_SETTLE_S,
  rivalGapS,
  rivalRacePosition,
  stepRivals,
} from "./rivals.js";
import {
  type GenCar,
  type GeneratedRivalRace,
  generateRivalRace,
} from "./rivals.race-gen.js";

const CI_SEED = 19019;
const CI_RUNS = 24;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const params = {
  seed: envInt("FC_SEED", CI_SEED),
  numRuns: envInt("FC_NUM_RUNS", CI_RUNS),
};

/** About 0.25 s a run locally; generous for slow CI machines. */
const timeoutMs = Math.max(30_000, params.numRuns * 2_000);

const EPS = 1e-9;
const markerOf = (x: number) => Math.floor(x * MARKERS_PER_LAP + EPS);

/** The holes in a race's frames: (last frame before, first frame after]. */
function holesOf(times: readonly number[]): [number, number][] {
  const holes: [number, number][] = [];
  times.forEach((t, i) => {
    const before = times[i - 1];
    if (before !== undefined && t - before > MAX_SAMPLE_GAP_S) {
      holes.push([before, t]);
    }
  });
  return holes;
}

/**
 * Whether car `idx` crossed marker `k` between frames a hole apart. "edge"
 * when it crossed within a microsecond of a frame next to a hole, where
 * rounding decides which side it falls on.
 */
function crossedInHole(
  race: GeneratedRivalRace,
  holes: readonly [number, number][],
  idx: number,
  k: number,
): boolean | "edge" {
  const t = race.timeAt(idx, k / MARKERS_PER_LAP);
  for (const [from, to] of holes) {
    if (Math.abs(t - from) < 1e-6 || Math.abs(t - to) < 1e-6) {
      return "edge";
    }
    if (t > from && t <= to) {
      return true;
    }
  }
  return false;
}

/**
 * The gap of `b` behind `a` at `t` from the physics. Null where the core
 * must not have one, with the reason.
 */
function expectedGap(
  race: GeneratedRivalRace,
  holes: readonly [number, number][],
  firstMarker: ReadonlyMap<number, number>,
  b: number,
  a: number,
  t: number,
): { gapS: number } | { gapS: null; hole: boolean } | "edge" {
  const kb = markerOf(race.posAt(b, t));
  const lastA = markerOf(race.posAt(a, t));
  const fromA = Math.max(
    firstMarker.get(a) ?? 0,
    lastA - HISTORY_LAPS * MARKERS_PER_LAP + 1,
  );
  const fromB = Math.max(
    firstMarker.get(b) ?? 0,
    kb - HISTORY_LAPS * MARKERS_PER_LAP + 1,
  );
  if (kb > lastA) {
    return { gapS: null, hole: false };
  }
  for (let k = kb; k >= fromB; k -= 1) {
    const inHoleB = crossedInHole(race, holes, b, k);
    if (inHoleB !== false) {
      return inHoleB === "edge" ? "edge" : { gapS: null, hole: true };
    }
    if (k < fromA) {
      return { gapS: null, hole: false };
    }
    const inHoleA = crossedInHole(race, holes, a, k);
    if (inHoleA === "edge") {
      return "edge";
    }
    if (!inHoleA) {
      const x = k / MARKERS_PER_LAP;
      return { gapS: race.timeAt(b, x) - race.timeAt(a, x) };
    }
  }
  return { gapS: null, hole: false };
}

const raceArb = fc.record({
  hz: fc.constantFrom(4, 5),
  durationS: fc.integer({ min: 120, max: 200 }),
  leaderStart: fc.double({ min: 4, max: 9, noNaN: true }),
  cars: fc.array(
    fc.record({
      gap: fc.double({ min: 0.02, max: 0.45, noNaN: true }),
      lapS: fc.double({ min: 20, max: 40, noNaN: true }),
    }),
    { minLength: 10, maxLength: 14 },
  ),
  slotShuffle: fc.integer({ min: 0, max: 1000 }),
  holes: fc.array(
    fc.record({
      /** Where hole i starts: 0.15 + 0.25 i + at, as a fraction of the race. */
      at: fc.double({ min: 0, max: 0.15, noNaN: true }),
      lengthS: fc.double({ min: 2.2, max: 8, noNaN: true }),
    }),
    { minLength: 1, maxLength: 3 },
  ),
});

describe("rival gaps property", () => {
  it.each([
    ["with CarIdxLapCompleted", true, false, false],
    ["without it, where inference is unambiguous", false, false, false],
    [
      "without it, with CarIdxPosition updated only at the line",
      false,
      true,
      false,
    ],
    ["with CarIdxLapCompleted, through holes in the data", true, false, true],
  ])(
    "match the physics %s",
    async (_name, withLapCompleted, positionsAtLine, withHoles) => {
      let lappedChecks = 0;
      let staleStarts = 0;
      let holeNulls = 0;
      let afterHoleChecks = 0;
      await fc.assert(
        fc.property(raceArb, (spec) => {
          let start = spec.leaderStart;
          // Non-contiguous, shuffled slots: order in the arrays is not
          // position order. 37 and 101 are coprime, so the keys differ.
          const keys = spec.cars.map(
            (_, i) => (i * 37 + spec.slotShuffle) % 101,
          );
          const sorted = [...keys].sort((a, b) => a - b);
          const cars: GenCar[] = spec.cars.map((car, i) => {
            if (i > 0) {
              start -= car.gap;
            }
            const carIdx = sorted.indexOf(keys[i] ?? 0) * 2 + 1;
            return {
              carIdx,
              carNumber: String(carIdx),
              carClass: "GT3",
              startPos: start,
              baseLapS: car.lapS,
            };
          });
          const t0 = 100;
          const holes = withHoles
            ? spec.holes.map((hole, i) => {
                const fromS = t0 + (0.15 + 0.25 * i + hole.at) * spec.durationS;
                return { fromS, toS: fromS + hole.lengthS };
              })
            : [];
          const firstHoleS = Math.min(...holes.map((hole) => hole.fromS));
          const race = generateRivalRace({
            hz: spec.hz,
            durationS: spec.durationS,
            t0,
            withLapCompleted,
            positionsAtLine,
            cars,
            holes,
          });
          const frameHoles = holesOf(race.times);
          // Checks start once every car has crossed the line and its
          // position has had time to settle.
          const checkFromS = positionsAtLine
            ? Math.max(
                ...cars.map((car) =>
                  race.timeAt(car.carIdx, Math.floor(car.startPos) + 1),
                ),
              ) + POSITION_SETTLE_S
            : 0;
          const firstMarker = new Map(
            cars.map((car) => [car.carIdx, markerOf(car.startPos) + 1]),
          );
          let state = initialRivalState();
          let checked = 0;
          race.frames.forEach((f, i) => {
            state = stepRivals(state, f, {
              playerCarIdx: cars[0]?.carIdx ?? 0,
            });
            const t = f.SessionTime;
            if (i === 0 && positionsAtLine) {
              const wrong = cars.some(
                (car) =>
                  Math.abs(
                    (rivalRacePosition(state, car.carIdx) ?? 0) -
                      (rivalRacePosition(state, cars[0]?.carIdx ?? 0) ?? 0) -
                      (race.posAt(car.carIdx, t) -
                        race.posAt(cars[0]?.carIdx ?? 0, t)),
                  ) > 0.5,
              );
              staleStarts += wrong ? 1 : 0;
            }
            if (
              t < checkFromS ||
              (i % 7 !== 0 && i !== race.frames.length - 1)
            ) {
              return;
            }
            for (const a of cars) {
              for (const b of cars) {
                const xa = race.posAt(a.carIdx, t);
                const xb = race.posAt(b.carIdx, t);
                const posA = rivalRacePosition(state, a.carIdx);
                const posB = rivalRacePosition(state, b.carIdx);
                expect(posA).not.toBeNull();
                expect(posB).not.toBeNull();
                // Lap differences, two or more included, come out right.
                expect((posA ?? 0) - (posB ?? 0)).toBeCloseTo(xa - xb, 9);
                if (xa <= xb) {
                  continue;
                }
                const expected = expectedGap(
                  race,
                  frameHoles,
                  firstMarker,
                  b.carIdx,
                  a.carIdx,
                  t,
                );
                const gap = rivalGapS(state, b.carIdx, a.carIdx);
                if (expected === "edge") {
                  continue;
                }
                if (expected.gapS === null) {
                  expect(gap).toBeNull();
                  holeNulls += expected.hole ? 1 : 0;
                  continue;
                }
                expect(gap).not.toBeNull();
                expect(gap ?? 0).toBeCloseTo(expected.gapS, 6);
                checked += 1;
                afterHoleChecks += t > firstHoleS ? 1 : 0;
                if (xa - xb >= 2) {
                  lappedChecks += 1;
                }
              }
            }
          });
          // Some pair must have been compared, lapped ones among them.
          expect(checked).toBeGreaterThan(0);
        }),
        params,
      );
      expect(lappedChecks).toBeGreaterThan(0);
      if (positionsAtLine) {
        // Stale positions did put some car a lap off at first sight.
        expect(staleStarts).toBeGreaterThan(0);
      }
      if (withHoles) {
        // Holes did hide gaps, and gaps came back after them.
        expect(holeNulls).toBeGreaterThan(0);
        expect(afterHoleChecks).toBeGreaterThan(0);
      }
    },
    timeoutMs,
  );
});
