/**
 * Multi-class fixture for EVA-19: GT3 and GT4, eleven cars on non-contiguous
 * CarIdx slots, constant pace, two pit stops with known pit-lane times. The
 * race is joined mid-way (lap 17 to 20), so a GT4 car is lapped inside its
 * own class and GT4 cars run two or more laps down on the GT3 player.
 *
 * Truth comes from the generator's knots (`truthGapS`, `posAt`), not from
 * the code under test. Pit entry and exit land on frames, and pace is
 * constant inside every lap, so gaps and pit loss are exact up to rounding.
 *
 * The third run sends `CarIdxPosition` as standings at the line, with two
 * passes made since the line and not yet shown: car 3 passed the player
 * (GT3) and car 11 passed car 12 (GT4). At first sight both are inferred a
 * lap down, and every car placed behind them in position order inherits
 * the error (car 11 and the GT4 cars after it end up two laps off). Once
 * the cars cross the line the counts recover, and every end-of-race check
 * below holds as in the other runs.
 */

import { describe, expect, it } from "vitest";
import {
  initialRivalState,
  type RivalEntry,
  type RivalReport,
  rivalRacePosition,
  rivalReport,
  stepRivals,
} from "./rivals.js";
import {
  type GenCar,
  type GeneratedRivalRace,
  generateRivalRace,
  truthGapS,
} from "./rivals.race-gen.js";

const PLAYER = 4;

const CARS: GenCar[] = [
  {
    carIdx: 1,
    carNumber: "1",
    carClass: "GT3",
    startPos: 20.5,
    baseLapS: 90.0,
  },
  {
    carIdx: 3,
    carNumber: "3",
    carClass: "GT3",
    startPos: 20.4,
    baseLapS: 90.3,
  },
  {
    carIdx: PLAYER,
    carNumber: "4",
    carClass: "GT3",
    startPos: 20.3,
    baseLapS: 90.5,
  },
  {
    carIdx: 6,
    carNumber: "6",
    carClass: "GT3",
    startPos: 20.1,
    baseLapS: 90.8,
  },
  {
    carIdx: 7,
    carNumber: "7",
    carClass: "GT3",
    startPos: 19.95,
    baseLapS: 91.0,
    // One green lap (crossing 20 to 21) before the stop.
    pits: [{ entryAbs: 21.92, laneTimeS: 30, laneSpan: 0.1 }],
  },
  {
    carIdx: 10,
    carNumber: "40",
    carClass: "GT4",
    startPos: 19.2,
    baseLapS: 99.0,
  },
  {
    carIdx: 11,
    carNumber: "41",
    carClass: "GT4",
    startPos: 18.7,
    baseLapS: 99.5,
    pits: [{ entryAbs: 20.93, laneTimeS: 32, laneSpan: 0.12 }],
  },
  {
    carIdx: 12,
    carNumber: "42",
    carClass: "GT4",
    startPos: 18.4,
    baseLapS: 100.0,
  },
  {
    carIdx: 13,
    carNumber: "43",
    carClass: "GT4",
    startPos: 18.0,
    baseLapS: 100.5,
  },
  // Lapped by the GT4 leader; nearly three laps down on the GT3 player.
  {
    carIdx: 14,
    carNumber: "44",
    carClass: "GT4",
    startPos: 17.8,
    baseLapS: 101.0,
  },
  {
    carIdx: 15,
    carNumber: "45",
    carClass: "GT4",
    startPos: 16.95,
    baseLapS: 104.0,
  },
];

/**
 * Car 3 crossed lap 20 at 75 s, after the player (72.85 s), and car 11
 * crossed lap 18 at 65 s, after car 12 (60 s): both passed mid-lap.
 */
const STALE_CROSSINGS = new Map([
  [3, 75],
  [11, 65],
]);

function race(withLapCompleted: boolean, stale: boolean): GeneratedRivalRace {
  return generateRivalRace({
    hz: 4,
    durationS: 300,
    withLapCompleted,
    positionsAtLine: stale,
    cars: stale
      ? CARS.map((car) => {
          const priorCrossingS = STALE_CROSSINGS.get(car.carIdx);
          return priorCrossingS === undefined
            ? car
            : { ...car, priorCrossingS };
        })
      : CARS,
  });
}

function report(
  r: GeneratedRivalRace,
  playerClass: string,
): RivalReport & { status: "ok" } {
  let state = initialRivalState();
  const context = { playerCarIdx: PLAYER, cars: r.info, playerClass };
  for (const f of r.frames) {
    state = stepRivals(state, f, context);
  }
  const result = rivalReport(state, context);
  if (result.status !== "ok") {
    throw new Error(result.reason);
  }
  return result;
}

function byCar(rivals: RivalEntry[], carIdx: number): RivalEntry {
  const rival = rivals.find((r) => r.carIdx === carIdx);
  if (rival === undefined) {
    throw new Error(`no rival ${carIdx}`);
  }
  return rival;
}

describe("multi-class race with CarIdxPosition only at the line", () => {
  const r = race(false, true);

  it("starts with the two passing cars, and every car placed behind them, off", () => {
    const first = r.frames[0];
    if (first === undefined) {
      throw new Error("no frames");
    }
    // Car 3 is ahead of the player on track but shown behind it, and car
    // 11 is ahead of car 12 but shown behind it.
    expect(first.CarIdxPosition[3]).toBeGreaterThan(
      first.CarIdxPosition[PLAYER] ?? 0,
    );
    expect(first.CarIdxPosition[11]).toBeGreaterThan(
      first.CarIdxPosition[12] ?? 0,
    );
    const state = stepRivals(initialRivalState(), first, {
      playerCarIdx: PLAYER,
    });
    const t = first.SessionTime;
    const offBy = (idx: number) =>
      Math.round(
        (rivalRacePosition(state, idx) ?? 0) -
          (rivalRacePosition(state, 1) ?? 0) -
          (r.posAt(idx, t) - r.posAt(1, t)),
      );
    // Position order 1, 4, 3, 6, 7, 10, 12, 11, 13, 14, 15. Car 3 at 0.4
    // goes behind the player at 0.3: -0.6, a lap off. Cars 6 to 12 each sit
    // under a lap behind the car before them in that order, so they follow
    // it. Car 11 at 0.7 then goes behind car 12 (one lap off already), a
    // second lap off, and cars 13 to 15 follow car 11.
    expect(CARS.map((car) => [car.carIdx, offBy(car.carIdx)])).toEqual([
      [1, 0],
      [3, -1],
      [PLAYER, 0],
      [6, -1],
      [7, -1],
      [10, -1],
      [11, -2],
      [12, -1],
      [13, -2],
      [14, -2],
      [15, -2],
    ]);
  });
});

describe.each([
  ["with CarIdxLapCompleted", true, "sdk", false],
  [
    "without CarIdxLapCompleted (unambiguous: every car is under a lap behind the car ahead at the start)",
    false,
    "inferred",
    false,
  ],
  [
    "without CarIdxLapCompleted, CarIdxPosition only at the line (two passes not yet shown)",
    false,
    "inferred",
    true,
  ],
] as const)("multi-class race %s", (_name, withLapCompleted, source, stale) => {
  const r = race(withLapCompleted, stale);
  const end = r.times.at(-1) ?? 0;
  const pos = (idx: number) => r.posAt(idx, end);
  const gt3 = report(r, "GT3");
  const gt4 = report(r, "GT4");

  it("keys every rival by CarIdx and lists both classes", () => {
    expect(gt3.rivals.map((x) => x.carIdx).sort((a, b) => a - b)).toEqual(
      CARS.map((c) => c.carIdx).filter((idx) => idx !== PLAYER),
    );
    for (const rival of gt3.rivals) {
      const car = CARS.find((c) => c.carIdx === rival.carIdx);
      expect(rival.carNumber).toBe(car?.carNumber);
      expect(rival.label).toBe(`#${car?.carNumber}`);
      expect(rival.carClass).toBe(car?.carClass);
      expect(rival.lapCountSource).toBe(source);
    }
  });

  it("ranks overall and in class by race position", () => {
    const order = [...CARS].sort((a, b) => pos(b.carIdx) - pos(a.carIdx));
    order.forEach((car, rank) => {
      const entry =
        car.carIdx === PLAYER ? gt3.player : byCar(gt3.rivals, car.carIdx);
      expect(entry?.overallPosition, `car ${car.carIdx}`).toBe(rank + 1);
    });
    for (const carClass of ["GT3", "GT4"]) {
      const inClass = order.filter((car) => car.carClass === carClass);
      inClass.forEach((car, rank) => {
        const entry =
          car.carIdx === PLAYER ? gt3.player : byCar(gt3.rivals, car.carIdx);
        expect(entry?.classPosition, `car ${car.carIdx}`).toBe(rank + 1);
      });
    }
  });

  it("gives class gaps and intervals that match the physics, laps included", () => {
    for (const carClass of ["GT3", "GT4"]) {
      const inClass = CARS.filter((car) => car.carClass === carClass).sort(
        (a, b) => pos(b.carIdx) - pos(a.carIdx),
      );
      const leader = inClass[0]?.carIdx ?? -1;
      inClass.forEach((car, rank) => {
        const entry =
          car.carIdx === PLAYER ? gt3.player : byCar(gt3.rivals, car.carIdx);
        const ahead = inClass[rank - 1]?.carIdx;
        if (rank === 0) {
          expect(entry?.gapToClassLeaderS).toBe(0);
          expect(entry?.intervalToCarAheadS).toBeNull();
        } else {
          expect(entry?.gapToClassLeaderS).toBeCloseTo(
            truthGapS(r, car.carIdx, leader, end),
            6,
          );
          expect(entry?.intervalToCarAheadS).toBeCloseTo(
            truthGapS(r, car.carIdx, ahead ?? -1, end),
            6,
          );
        }
        expect(entry?.lapsToClassLeader).toBe(
          Math.floor(pos(leader) - pos(car.carIdx)),
        );
      });
    }
  });

  it("has a GT4 car lapped in its class and GT4 cars two or more laps down on the player", () => {
    const lapped = byCar(gt3.rivals, 14);
    expect(lapped.lapsToClassLeader).toBe(1);
    expect(lapped.gapToClassLeaderS).toBeGreaterThan(99);
    expect(lapped.lapsBehindPlayer).toBe(2);
    expect(lapped.lapsAheadOfPlayer).toBe(0);
    // Two laps and change, as a time gap, not wrapped to under a lap.
    expect(lapped.gapToPlayerS).toBeCloseTo(-truthGapS(r, 14, PLAYER, end), 6);
    expect(lapped.gapToPlayerS).toBeLessThan(-2 * 90.5);
    const last = byCar(gt3.rivals, 15);
    expect(last.lapsToClassLeader).toBe(2);
    expect(last.gapToClassLeaderS).toBeCloseTo(truthGapS(r, 15, 10, end), 6);
  });

  it("signs the gap to the player: positive ahead, negative behind", () => {
    expect(byCar(gt3.rivals, 3).gapToPlayerS).toBeCloseTo(
      truthGapS(r, PLAYER, 3, end),
      6,
    );
    expect(byCar(gt3.rivals, 6).gapToPlayerS).toBeCloseTo(
      -truthGapS(r, 6, PLAYER, end),
      6,
    );
  });

  it("sees each stop: count, lap, pit-lane time and the new stint", () => {
    const seven = byCar(gt3.rivals, 7);
    const pit = r.pitTimes(7)[0];
    expect(seven.pit.stops).toBe(1);
    expect(seven.pit.lastStopLap).toBe(
      Math.floor(pit?.inAbs ?? 0) + 1 - (source === "sdk" ? 0 : 20),
    );
    expect(seven.pit.lastPitLaneTimeS).toBeCloseTo(30, 9);
    expect(seven.pit.inPitLane).toBe(false);
    // Out lap ends at crossing floor(22.02) + 1 = 23: stint lap of the lap
    // in progress = floor(pos) + 1 - 23.
    expect(seven.pit.stintLaps).toBe(Math.floor(pos(7)) + 1 - 23);
    // Joined mid-race and never seen pitting: the stint is unknown.
    expect(byCar(gt3.rivals, 1).pit.stintLaps).toBeNull();
    expect(byCar(gt3.rivals, 1).pit.stops).toBe(0);
    const eleven = byCar(gt3.rivals, 11);
    expect(eleven.pit.stops).toBe(1);
    expect(eleven.pit.lastPitLaneTimeS).toBeCloseTo(32, 9);
  });

  it("keeps pit laps out of recent pace", () => {
    // Car 7's laps through the pit lane take far longer than 91 s.
    expect(byCar(gt3.rivals, 7).recentPaceS).toBeCloseTo(91.0, 6);
    expect(byCar(gt3.rivals, 11).recentPaceS).toBeCloseTo(99.5, 6);
    expect(gt3.player?.recentPaceS).toBeCloseTo(90.5, 6);
  });

  it("estimates pit loss per class from observed stops", () => {
    // GT3: 30 s in the lane over 0.1 lap that takes 0.1 * 91.0 = 9.1 s
    // at race pace: 20.9 s lost.
    expect(gt3.pitLoss).toEqual({
      valueS: expect.closeTo(20.9, 6),
      source: "observed",
      stops: 1,
    });
    // GT4: 32 - 0.12 * 99.5 = 32 - 11.94 = 20.06.
    expect(gt4.pitLoss?.valueS).toBeCloseTo(20.06, 6);
  });

  it("says why there is no undercut call: no stint data, no degradation model", () => {
    expect(gt3.degradation).toBeNull();
    expect(gt3.undercut).toEqual({
      status: "insufficient_data",
      reason: "no_degradation_model",
      targetCarIdx: 3,
    });
    expect(gt3.overcut.status).toBe("insufficient_data");
  });
});
