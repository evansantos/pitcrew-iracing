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
 *   FC_SEED=7 FC_NUM_RUNS=200 pnpm --filter @pitcrew/core exec vitest run src/rivals.property.test.ts
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HISTORY_LAPS,
  initialRivalState,
  MARKERS_PER_LAP,
  rivalGapS,
  rivalRacePosition,
  stepRivals,
} from "./rivals.js";
import {
  type GenCar,
  generateRivalRace,
  truthGapS,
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
});

describe("rival gaps property", () => {
  it.each([
    ["with CarIdxLapCompleted", true],
    ["without it, where inference is unambiguous", false],
  ])(
    "match the physics %s",
    (_name, withLapCompleted) => {
      let lappedChecks = 0;
      fc.assert(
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
          const race = generateRivalRace({
            hz: spec.hz,
            durationS: spec.durationS,
            withLapCompleted,
            cars,
          });
          const firstMarker = new Map(
            cars.map((car) => [car.carIdx, markerOf(car.startPos) + 1]),
          );
          let state = initialRivalState();
          let checked = 0;
          race.frames.forEach((f, i) => {
            state = stepRivals(state, f, {
              playerCarIdx: cars[0]?.carIdx ?? 0,
            });
            if (i % 7 !== 0 && i !== race.frames.length - 1) {
              return;
            }
            const t = f.SessionTime;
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
                const kb = markerOf(xb);
                const lastA = markerOf(xa);
                const fromA = Math.max(
                  firstMarker.get(a.carIdx) ?? 0,
                  lastA - HISTORY_LAPS * MARKERS_PER_LAP + 1,
                );
                const available =
                  kb >= (firstMarker.get(b.carIdx) ?? 0) &&
                  kb >= fromA &&
                  kb <= lastA;
                const gap = rivalGapS(state, b.carIdx, a.carIdx);
                if (!available) {
                  expect(gap).toBeNull();
                  continue;
                }
                expect(gap).not.toBeNull();
                expect(gap ?? 0).toBeCloseTo(
                  truthGapS(race, b.carIdx, a.carIdx, t),
                  6,
                );
                checked += 1;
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
    },
    timeoutMs,
  );
});
