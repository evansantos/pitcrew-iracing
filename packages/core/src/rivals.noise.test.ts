/**
 * Pit calls on noisy laps. Races come from the generator's physics, with
 * random lap noise and spins added to it; what a call should say comes from
 * the numbers the race was built with (tyre slope, base pace, true gap),
 * never from the fit under test.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MANEUVER_MARGIN_S,
  initialRivalState,
  rivalReport,
  stepRivals,
} from "./rivals.js";
import {
  type GenCar,
  generateRivalRace,
  truthGapS,
} from "./rivals.race-gen.js";

const LAP_S = 60;
const PLAYER = 2;

/** Uniform draws in 0..1 (mulberry32). */
function draws(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One normal draw (Box-Muller). */
function normal(draw: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - draw())) * Math.cos(2 * Math.PI * draw());
}

interface Scenario {
  cars: number;
  degSPerLap: number;
  noiseS: number;
  /** Chance that a lap has a 5 to 25 s loss. */
  spins: number;
  races: number;
}

/**
 * Races from the grid, equal cars 0.6 s apart, no stops. Once a lap, from lap
 * 5 to lap 15, compares the undercut call with the truth: an undercut now
 * gains the tyre slope times the laps on the car ahead's tyres.
 */
function tally(scenario: Scenario) {
  const seen = { checks: 0, viable: 0, wrong: 0, clear: 0, clearViable: 0 };
  for (let seed = 1; seed <= scenario.races; seed += 1) {
    const draw = draws(seed * 7919);
    const cars: GenCar[] = Array.from({ length: scenario.cars }, (_, i) => {
      const extra = Array.from(
        { length: 40 },
        () =>
          normal(draw) * scenario.noiseS +
          (draw() < scenario.spins ? 5 + 20 * draw() : 0),
      );
      return {
        carIdx: i,
        carNumber: String(i),
        carClass: "GT3",
        startPos: 0.01 * (scenario.cars - i),
        baseLapS: LAP_S,
        degSPerLap: scenario.degSPerLap,
        extraS: (crossing) => extra[crossing] ?? 0,
      };
    });
    const race = generateRivalRace({
      hz: 1,
      durationS: 16 * LAP_S,
      withLapCompleted: true,
      cars,
    });
    const context = {
      playerCarIdx: PLAYER,
      playerClass: "GT3",
      cars: race.info,
    };
    let state = initialRivalState();
    race.frames.forEach((frame, i) => {
      state = stepRivals(state, frame, context);
      if (i < 5 * LAP_S || i % LAP_S !== 0) {
        return;
      }
      const report = rivalReport(state, context);
      if (report.status !== "ok" || report.undercut.targetCarIdx === null) {
        return;
      }
      const target = report.undercut.targetCarIdx;
      const t = frame.SessionTime;
      const lapsOnTyres = Math.floor(race.posAt(target, t));
      const spareS =
        scenario.degSPerLap * lapsOnTyres -
        truthGapS(race, PLAYER, target, t) -
        DEFAULT_MANEUVER_MARGIN_S;
      const viable = report.undercut.status === "ok" && report.undercut.viable;
      seen.checks += 1;
      seen.viable += viable ? 1 : 0;
      seen.wrong += viable && spareS <= 0 ? 1 : 0;
      if (spareS > 2 * scenario.noiseS + 0.5) {
        seen.clear += 1;
        seen.clearViable += viable ? 1 : 0;
      }
    });
  }
  return seen;
}

describe("pit calls on noisy laps", () => {
  it.each([
    ["0.5 s of lap noise", { cars: 8, noiseS: 0.5, spins: 0 }],
    ["1 s of lap noise", { cars: 8, noiseS: 1, spins: 0 }],
    ["spins", { cars: 8, noiseS: 0.3, spins: 0.05 }],
    ["a small field", { cars: 3, noiseS: 0.5, spins: 0 }],
    ["a small field with spins", { cars: 3, noiseS: 0.3, spins: 0.05 }],
  ])(
    "almost never calls an undercut that loses time viable: %s",
    (_name, field) => {
      const seen = tally({ ...field, degSPerLap: 0.05, races: 20 });
      expect(seen.checks).toBeGreaterThan(150);
      expect(seen.wrong / seen.checks).toBeLessThan(0.01);
    },
  );

  it.each([
    ["0.5 s of lap noise", { cars: 8, noiseS: 0.5, spins: 0 }],
    ["1 s of lap noise", { cars: 8, noiseS: 1, spins: 0 }],
    ["spins", { cars: 8, noiseS: 0.3, spins: 0.05 }],
    ["a small field", { cars: 3, noiseS: 0.5, spins: 0 }],
  ])("still calls a clear undercut viable: %s", (_name, field) => {
    const seen = tally({ ...field, degSPerLap: 0.4, races: 20 });
    expect(seen.clear).toBeGreaterThan(50);
    expect(seen.clearViable / seen.clear).toBeGreaterThan(0.85);
    expect(seen.wrong / seen.checks).toBeLessThan(0.01);
  });
});
